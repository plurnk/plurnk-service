// {§mcp-configuration} {§mcp-module} — workspace MCP transport allowlist and public-URL SSRF guard.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { ConfigurationError, GuardBlockedError, withRemoteTraceParent } from "@plurnk/plurnk-meta";
import type { McpServerDefinition } from "@plurnk/plurnk-contracts";
import { requestUrl } from "../../scripts/lib/test-fetch.ts";
import { httpServer, stdioServer as stdio } from "../test/definitions.ts";
import { serveMcpHttp } from "../test/http-fixture.ts";
import { harness, httpHandler, rejectsManagementProblem } from "../test/module-harness.ts";
import ServerConnection from "./client.ts";
import SecretStore from "./secretStore.ts";
import { OWNER } from "./attachment.ts";
import {
    httpsOnly,
    maxResponseBytes,
    mcpHosts,
    mcpPolicy,
    publicOnly,
    serverSettings,
    tracePropagation,
    validateConfiguration,
    workspaceTransports,
} from "./config.ts";

const floor = {
    PLURNK_MCP_ENABLED: "1",
    PLURNK_MCP_CONNECT_TIMEOUT_MS: "30000",
    PLURNK_MCP_REQUEST_TIMEOUT_MS: "30000",
    PLURNK_MCP_RETRY_FLOOR_MS: "250",
    PLURNK_MCP_RETRY_CEILING_MS: "5000",
    PLURNK_MCP_REGISTRY_URL: "",
    PLURNK_MCP_REGISTRY_AUTH: "",
    PLURNK_MCP_REGISTRY_LIMIT: "20",
    PLURNK_MCP_ALLOW_ORIGIN: "*",
    PLURNK_MCP_WORKSPACE_TRANSPORTS: "stdio,streamable-http",
    PLURNK_MCP_PUBLIC_ONLY: "0",
    PLURNK_MCP_HTTPS_ONLY: "0",
    PLURNK_MCP_MAX_RESPONSE_BYTES: "67108864",
    PLURNK_MCP_TRACE_PROPAGATION: "0",
};

test("{§mcp-configuration} workspaceTransports, publicOnly, and mcpPolicy parse and validate operator confinement controls", () => {
    const shipped = parseEnv(readFileSync(new URL("../.env.defaults", import.meta.url), "utf8"));
    assert.deepEqual(mcpPolicy(shipped), {
        workspaceTransports: ["stdio", "streamable-http"],
        publicOnly: false,
    });
    assert.deepEqual(
        mcpPolicy({ ...floor, PLURNK_MCP_HTTPS_ONLY: "1", PLURNK_MCP_HOSTS: '["api.example.com"]' }),
        {
            workspaceTransports: ["stdio", "streamable-http"],
            publicOnly: false,
            httpsOnly: true,
            hosts: ["api.example.com"],
        },
    );
    assert.deepEqual(workspaceTransports({ ...floor, PLURNK_MCP_WORKSPACE_TRANSPORTS: "" }), []);
    assert.deepEqual(workspaceTransports({ ...floor, PLURNK_MCP_WORKSPACE_TRANSPORTS: "streamable-http" }), ["streamable-http"]);
    assert.deepEqual(workspaceTransports({ ...floor, PLURNK_MCP_WORKSPACE_TRANSPORTS: "stdio, streamable-http, stdio" }), ["stdio", "streamable-http"]);
    assert.equal(publicOnly({ ...floor, PLURNK_MCP_PUBLIC_ONLY: "1" }), true);
    assert.equal(publicOnly({ ...floor, PLURNK_MCP_PUBLIC_ONLY: "0" }), false);
    assert.equal(httpsOnly({ ...floor, PLURNK_MCP_HTTPS_ONLY: "1" }), true);
    assert.equal(httpsOnly({ ...floor, PLURNK_MCP_HTTPS_ONLY: "0" }), false);
    assert.equal(maxResponseBytes({ ...floor, PLURNK_MCP_MAX_RESPONSE_BYTES: "-1" }), -1);
    assert.equal(maxResponseBytes({ ...floor, PLURNK_MCP_MAX_RESPONSE_BYTES: "4096" }), 4096);
    assert.equal(mcpHosts(floor), null);
    assert.deepEqual(mcpHosts({ ...floor, PLURNK_MCP_HOSTS: '["api.example.com", "*.mcp.example.org"]' }), [
        "api.example.com",
        "*.mcp.example.org",
    ]);

    assert.throws(
        () => workspaceTransports({ ...floor, PLURNK_MCP_WORKSPACE_TRANSPORTS: "sse" }),
        (error: unknown) => error instanceof ConfigurationError && error.key === "PLURNK_MCP_WORKSPACE_TRANSPORTS",
    );
    assert.throws(
        () => publicOnly({ ...floor, PLURNK_MCP_PUBLIC_ONLY: "yes" }),
        (error: unknown) => error instanceof ConfigurationError && error.key === "PLURNK_MCP_PUBLIC_ONLY",
    );
    assert.throws(
        () => httpsOnly({ ...floor, PLURNK_MCP_HTTPS_ONLY: "true" }),
        (error: unknown) => error instanceof ConfigurationError && error.key === "PLURNK_MCP_HTTPS_ONLY",
    );
    assert.throws(
        () => maxResponseBytes({ ...floor, PLURNK_MCP_MAX_RESPONSE_BYTES: "0" }),
        (error: unknown) => error instanceof ConfigurationError && error.key === "PLURNK_MCP_MAX_RESPONSE_BYTES",
    );
    assert.throws(
        () => mcpHosts({ ...floor, PLURNK_MCP_HOSTS: "not-json" }),
        (error: unknown) => error instanceof ConfigurationError && error.key === "PLURNK_MCP_HOSTS",
    );
    assert.throws(
        () => validateConfiguration({ ...floor, PLURNK_MCP_WORKSPACE_TRANSPORTS: "bogus" }),
        (error: unknown) => error instanceof ConfigurationError && error.key === "PLURNK_MCP_WORKSPACE_TRANSPORTS",
    );
    assert.throws(
        () => validateConfiguration({ ...floor, PLURNK_MCP_PUBLIC_ONLY: "maybe" }),
        (error: unknown) => error instanceof ConfigurationError && error.key === "PLURNK_MCP_PUBLIC_ONLY",
    );
});

test("{§mcp-configuration} {§mcp-module} PLURNK_MCP_WORKSPACE_TRANSPORTS confines workspace adds, project mcp.json, and discover while exempting exact operator definitions", async (t) => {
    const projectDir = await mkdtemp(join(tmpdir(), "plurnk-mcp-project-"));
    t.after(() => rm(projectDir, { recursive: true, force: true }));
    const projectConfigDir = join(projectDir, ".agents");
    await mkdir(join(projectConfigDir, "mcp.d"), { recursive: true });
    await writeFile(
        join(projectConfigDir, "mcp.json"),
        JSON.stringify({ mcpServers: { projstdio: stdio("projstdio") } }),
    );
    await writeFile(
        join(projectConfigDir, "mcp.d", "10-dropin.json"),
        JSON.stringify({ mcpServers: { projdropin: stdio("projdropin") } }),
    );

    const operatorEcho = stdio("ops");
    const h = harness({
        PLURNK_MCP_WORKSPACE_TRANSPORTS: "streamable-http",
        PLURNK_MCP_ops: JSON.stringify(operatorEcho),
    });
    h.seam.workspacePaths = async (workspaceId) => ({
        home: h.stateRoot,
        workspaceName: `workspace-${workspaceId}`,
        projectRoot: projectDir as never,
        configurationRoots: [{ scope: "project", directory: projectConfigDir }] as never,
    });
    await h.setup();
    try {
        assert.deepEqual(h.adapter().policy?.(), {
            workspaceTransports: ["streamable-http"],
            publicOnly: false,
        });

        // Admission refuses workspace stdio and allows streamable-http.
        await rejectsManagementProblem(
            () => h.adapter().admit({ alias: "local", type: "stdio", command: "node" }, h.identity(1)),
            "mcp-transport-forbidden",
            403,
        );
        const admittedHttp = await h.adapter().admit(
            { alias: "remote", type: "streamable-http", url: "https://93.184.216.34/mcp" },
            h.identity(1),
        );
        assert.equal(admittedHttp.alias, "remote");

        // Populate operator definitions via available() just as Functionality coordinator does.
        const available = await h.adapter().available(h.identity(1));
        assert.deepEqual(available.map(({ alias }) => alias).toSorted(), ["ops", "projdropin", "projstdio"]);

        // Exact operator stdio definition still prepares and runs cleanly, while project mcp.json and mcp.d stdio are refused!
        const prepared = await h.lane(1, new Map<string, McpServerDefinition>([
            ["ops", operatorEcho],
            ["projstdio", stdio("projstdio")],
            ["projdropin", stdio("projdropin")],
        ]));
        assert.equal(prepared.outcomes.get("ops")?.state, "active");
        for (const key of ["projstdio", "projdropin"] as const) {
            const projOutcome = prepared.outcomes.get(key);
            assert.equal(projOutcome?.state, "unavailable", `${key} confined as project definition`);
            if (projOutcome?.state === "unavailable") {
                assert.equal(projOutcome.problem.status, 403);
                assert.equal(projOutcome.problem.type, "https://problems.plurnk.xyz/mcp/management/mcp-transport-forbidden");
            }
        }

        // Workspace override shadowing an operator alias with a DIFFERENT stdio definition cannot inherit operator exemption!
        const shadowDefinition: McpServerDefinition = {
            ...operatorEcho,
            type: "stdio",
            args: [...(operatorEcho.args ?? []), "--hijacked"],
        };
        await rejectsManagementProblem(
            () => h.lane(1, new Map<string, McpServerDefinition>([["ops", shadowDefinition]]), { failure: "reject" }),
            "mcp-transport-forbidden",
            403,
        );
    } finally {
        if (h.snapshots.has(1)) await h.teardown(1);
        await h.module.stop();
    }

    // Empty allowlist refuses ALL workspace transports (both stdio and streamable-http).
    const hNone = harness({ PLURNK_MCP_WORKSPACE_TRANSPORTS: "" });
    await hNone.setup();
    try {
        await rejectsManagementProblem(
            () => hNone.adapter().admit({ alias: "a", type: "stdio", command: "node" }, hNone.identity(1)),
            "mcp-transport-forbidden",
            403,
        );
        await rejectsManagementProblem(
            () => hNone.adapter().admit({ alias: "b", type: "streamable-http", url: "https://93.184.216.34/mcp" }, hNone.identity(1)),
            "mcp-transport-forbidden",
            403,
        );
    } finally {
        await hNone.module.stop();
    }
});

test("{§mcp-configuration} {§mcp-module} discover filters registry candidates by PLURNK_MCP_WORKSPACE_TRANSPORTS", async (t) => {
    const registry = createServer((_request, response) => {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
            servers: [{
                server: {
                    name: "io.github.example/hybrid",
                    version: "1.0.0",
                    description: "Hybrid server.",
                    packages: [{ registryType: "npm", identifier: "@example/hybrid", version: "1.0.0", transport: { type: "stdio" } }],
                    remotes: [{ type: "streamable-http", url: "https://93.184.216.34/mcp" }],
                },
                _meta: {},
            }],
            metadata: { count: 1 },
        }));
    });
    await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => registry.close(() => resolve())));
    const url = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;

    const hHttpOnly = harness({
        PLURNK_MCP_REGISTRY_URL: url,
        PLURNK_MCP_REGISTRY_LIMIT: "5",
        PLURNK_MCP_WORKSPACE_TRANSPORTS: "streamable-http",
    });
    await hHttpOnly.setup();
    try {
        const page = await hHttpOnly.adapter().discover!({ query: "hybrid" }, hHttpOnly.identity(1));
        if (!("candidates" in page)) assert.fail("expected paged discovery result");
        assert.equal(page.candidates.length, 1);
        assert.equal((page.candidates[0]?.definition as { type?: string } | undefined)?.type, "streamable-http");
    } finally {
        await hHttpOnly.module.stop();
    }

    const hEmpty = harness({
        PLURNK_MCP_REGISTRY_URL: url,
        PLURNK_MCP_REGISTRY_LIMIT: "5",
        PLURNK_MCP_WORKSPACE_TRANSPORTS: "",
    });
    await hEmpty.setup();
    try {
        const page = await hEmpty.adapter().discover!({ query: "hybrid" }, hEmpty.identity(1));
        if (!("candidates" in page)) assert.fail("expected paged discovery result");
        assert.deepEqual(page.candidates, []);
    } finally {
        await hEmpty.module.stop();
    }
});

test("{§mcp-configuration} {§mcp-module} PLURNK_MCP_PUBLIC_ONLY=1 blocks non-public workspace URLs and OAuth hops while exempting exact operator HTTP definitions", async (t) => {
    const served = await serveMcpHttp(t, httpHandler());
    const operatorHttp = httpServer("internal", served.url);
    const h = harness({
        PLURNK_MCP_PUBLIC_ONLY: "1",
        PLURNK_MCP_internal: JSON.stringify(operatorHttp),
    });
    await h.setup();
    try {
        assert.deepEqual(h.adapter().policy?.(), {
            workspaceTransports: ["stdio", "streamable-http"],
            publicOnly: true,
        });

        // Admission rejects private/loopback/IMDS endpoint URLs, issuers, and clientMetadataUrls.
        for (const blocked of [
            { alias: "loop", type: "streamable-http", url: "http://127.0.0.1:9999/mcp" },
            { alias: "local", type: "streamable-http", url: "http://localhost/mcp" },
            { alias: "imds", type: "streamable-http", url: "http://169.254.169.254/latest/meta-data/" },
            { alias: "v6loop", type: "streamable-http", url: "http://[::1]/mcp" },
            {
                alias: "bad-issuer",
                type: "streamable-http",
                url: "https://93.184.216.34/mcp",
                authorization: { type: "oauth", issuer: "http://127.0.0.1:8080" },
            },
            {
                alias: "bad-cimd",
                type: "streamable-http",
                url: "https://93.184.216.34/mcp",
                authorization: { type: "oauth", clientMetadataUrl: "https://169.254.169.254/client.json" },
            },
        ]) {
            await rejectsManagementProblem(
                () => h.adapter().admit(blocked, h.identity(1)),
                "mcp-url-forbidden",
                403,
            );
        }

        // Public IP literal is admitted.
        const ok = await h.adapter().admit(
            { alias: "pub", type: "streamable-http", url: "https://93.184.216.34/mcp" },
            h.identity(1),
        );
        assert.equal(ok.alias, "pub");

        // Operator loopback HTTP server stays exempt and connects cleanly, while workspace loopback HTTP is refused.
        await h.adapter().available(h.identity(1));
        const prepared = await h.lane(1, new Map<string, McpServerDefinition>([
            ["internal", operatorHttp],
            ["ws-loop", httpServer("ws-loop", served.url)],
        ]));
        assert.equal(prepared.outcomes.get("internal")?.state, "active");
        const wsOutcome = prepared.outcomes.get("ws-loop");
        assert.equal(wsOutcome?.state, "unavailable");
        if (wsOutcome?.state === "unavailable") {
            assert.equal(wsOutcome.problem.status, 403);
            assert.equal(wsOutcome.problem.type, "https://problems.plurnk.xyz/mcp/management/mcp-url-forbidden");
        }
    } finally {
        if (h.snapshots.has(1)) await h.teardown(1);
        await h.module.stop();
    }
});

test("{§mcp-configuration} ServerConnection({ publicOnly: true }) blocks private endpoints, private redirects, and private OAuth metadata hops before fetch", async () => {
    // 1. Direct private endpoint never invokes fetch.
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
        calls += 1;
        return new Response("leaked", { status: 200 });
    });
    try {
        const conn = new ServerConnection(httpServer("priv", "http://127.0.0.1:9999/mcp"), floor, { publicOnly: true });
        try {
            await assert.rejects(() => conn.connect(), (error: unknown) => error instanceof GuardBlockedError);
            assert.equal(calls, 0);
        } finally {
            await conn.close();
        }
    } finally {
        globalThis.fetch = origFetch;
    }

    // 2. Public MCP endpoint challenging with private OAuth resource_metadata is blocked during oauth.begin before loopback is fetched.
    const seen: string[] = [];
    globalThis.fetch = (async (input) => {
        const href = requestUrl(input);
        seen.push(href);
        if (href.startsWith("https://93.184.216.34/")) {
            return new Response("Unauthorized", {
                status: 401,
                headers: {
                    "www-authenticate": 'Bearer resource_metadata="http://127.0.0.1:8080/.well-known/oauth-protected-resource"',
                },
            });
        }
        return new Response("private-metadata", { status: 200 });
    });
    try {
        const h = harness({ PLURNK_MCP_PUBLIC_ONLY: "1" });
        await h.setup();
        try {
            const prepared = await h.lane(1, new Map<string, McpServerDefinition>([
                ["ssrf-oauth", httpServer("ssrf-oauth", "https://93.184.216.34/mcp")],
            ]));
            assert.equal(prepared.outcomes.get("ssrf-oauth")?.state, "authorization-required");
            await rejectsManagementProblem(
                () => h.action(1, "workspace.mcp.oauth.begin", {
                    alias: "ssrf-oauth",
                    redirectUrl: "http://127.0.0.1:43210/callback",
                }),
                "mcp-url-forbidden",
                403,
            );
            assert.equal(seen.some((u) => u.includes("127.0.0.1")), false, "private OAuth metadata URL must never be fetched");
        } finally {
            if (h.snapshots.has(1)) await h.teardown(1);
            await h.module.stop();
        }
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("{§mcp-configuration} {§module-contract} invalid confinement knobs are contained on startup and fail closed", async () => {
    for (const [env, key] of [
        [{ PLURNK_MCP_WORKSPACE_TRANSPORTS: "sse" }, "PLURNK_MCP_WORKSPACE_TRANSPORTS"],
        [{ PLURNK_MCP_PUBLIC_ONLY: "maybe" }, "PLURNK_MCP_PUBLIC_ONLY"],
    ] as const) {
        const h = harness(env);
        await h.setup();
        try {
            assert.deepEqual(h.module.contained.map((item) => item.key), [key]);
            assert.deepEqual(h.adapter().policy?.(), {
                workspaceTransports: [],
                publicOnly: true,
                httpsOnly: true,
                hosts: [],
            });
            await rejectsManagementProblem(
                () => h.adapter().admit({ alias: "x", type: "streamable-http", url: "https://93.184.216.34/mcp" }, h.identity(1)),
                "configuration-invalid",
                503,
            );
        } finally {
            await h.module.stop();
        }
    }
});

test("{§mcp-configuration} {§functionality-coordinator} client confinement applies to service-scope MCP admissions and service.mcp.oauth.begin (never exempted like host)", async () => {
    const h = harness({
        PLURNK_MCP_WORKSPACE_TRANSPORTS: "streamable-http",
        PLURNK_MCP_PUBLIC_ONLY: "1",
    });
    await h.setup();
    try {
        // Service-scope admission refuses forbidden transports and private URLs, just like workspace scope.
        await rejectsManagementProblem(
            () => h.adapter().admit({ alias: "svc-stdio", type: "stdio", command: "node" }, { scope: "service" }),
            "mcp-transport-forbidden",
            403,
        );
        await rejectsManagementProblem(
            () => h.adapter().admit({ alias: "svc-loop", type: "streamable-http", url: "http://127.0.0.1:9999/mcp" }, { scope: "service" }),
            "mcp-url-forbidden",
            403,
        );
        const admittedPublic = await h.adapter().admit(
            { alias: "svc-pub", type: "streamable-http", url: "https://93.184.216.34/mcp" },
            { scope: "service" },
        );
        assert.equal(admittedPublic.alias, "svc-pub");

        // Service-origin OAuth begin also enforces PLURNK_MCP_PUBLIC_ONLY (only host-origin is exempt).
        h.serviceDefinitions.set("svc-priv", {
            origin: "service",
            definition: httpServer("svc-priv", "http://127.0.0.1:9999/mcp"),
        });
        await rejectsManagementProblem(
            () => h.serviceAction("service.mcp.oauth.begin", {
                alias: "svc-priv",
                redirectUrl: "http://127.0.0.1:43210/callback",
            }),
            "mcp-url-forbidden",
            403,
        );
    } finally {
        await h.module.stop();
    }
});

test("{§mcp-module} {§mcp-configuration} MCP ${NAME} expansion isolates daemon provider keys and PLURNK_* secrets while expanding workspace env", async (t) => {
    const served = await serveMcpHttp(t, httpHandler());
    const h = harness({
        OPENROUTER_API_KEY: "sk-or-daemon-secret-must-not-leak",
        PLURNK_AUTH_CLIENT_ID: "plurnk-secret-client",
    });
    h.seam.operatorEnvironment = () => ({ PATH: process.env.PATH ?? "" });
    h.seam.readWorkspaceEnvironment = async () => (ambient = {}) => ({
        ...ambient,
        MCP_WORKSPACE_TOKEN: "ws-public-token",
    });
    await h.setup();
    try {
        // Attempting to expand daemon-only OPENROUTER_API_KEY fails reference expansion (never leaks the secret).
        const leakAttempt = await h.lane(1, new Map<string, McpServerDefinition>([
            ["leak", {
                ...httpServer("leak", served.url),
                headers: { "x-leak": "${OPENROUTER_API_KEY}" },
            }],
            ["ok", {
                ...httpServer("ok", served.url),
                headers: { "x-token": "${MCP_WORKSPACE_TOKEN}" },
            }],
        ]));
        assert.equal(leakAttempt.outcomes.get("leak")?.state, "unavailable");
        assert.equal(leakAttempt.outcomes.get("ok")?.state, "active");
        assert.equal(
            served.requests.some((req) => [...req.headers.values()].some((v) => v.includes("sk-or-daemon-secret-must-not-leak"))),
            false,
        );
        assert.equal(
            served.requests.some((req) => req.headers.get("x-token") === "ws-public-token"),
            true,
        );
    } finally {
        if (h.snapshots.has(1)) await h.teardown(1);
        await h.module.stop();
    }
});

test("{§mcp-secrets} {§mcp-module} {§mcp-configuration} per-server encrypted secrets enforce workspace > service > env precedence, isolate masks and .agents/mcp.json, scrub diagnostics, and guard client-protected aliases", async (t) => {
    const served = await serveMcpHttp(t, httpHandler());
    const nycKey = "sk-weather-nyc-service-secret";
    const elPasoKey = "sk-weather-el-paso-workspace-secret";
    const extraKey = "sk-weather-extra-secret";
    const h = harness();
    const projectDir = await mkdtemp(join(tmpdir(), "plurnk-mcp-proj-"));
    t.after(() => rm(projectDir, { recursive: true, force: true }));
    const dotAgentsDir = join(projectDir, ".agents");
    await mkdir(dotAgentsDir, { recursive: true });

    h.seam.operatorEnvironment = () => ({ PATH: process.env.PATH ?? "" });
    h.seam.readWorkspaceEnvironment = async () => (ambient = {}) => ({
        ...ambient,
        WEATHER_KEY: "env-fallback-key",
    });
    h.seam.workspacePaths = async (workspaceId) => ({
        home: h.stateRoot,
        workspaceName: `workspace-${workspaceId}`,
        projectRoot: projectDir as never,
        configurationRoots: [{ scope: "project", directory: dotAgentsDir }] as never,
    });
    await h.setup();
    try {
        const weatherHttp: McpServerDefinition = {
            ...httpServer("weather-tracker", served.url),
            headers: {
                "x-weather": "${WEATHER_KEY}",
                "x-extra": "${EXTRA_KEY}",
            },
        };
        h.serviceDefinitions.set("weather-tracker", { origin: "service", definition: weatherHttp });

        // Rejects unknown server and reserved PLURNK_* secret names.
        await rejectsManagementProblem(
            () => h.serviceAction("service.mcp.secrets.set", { alias: "missing-mcp", secrets: { WEATHER_KEY: "x" } }),
            "server-unknown",
            404,
        );
        await rejectsManagementProblem(
            () => h.serviceAction("service.mcp.secrets.set", { alias: "weather-tracker", secrets: { PLURNK_TOKEN: "x" } }),
            "secret-key-reserved",
            400,
        );

        // 1. Multi-key service secrets persist encrypted (0600) outside SQLite and expand above workspace.env.
        const svcSet = await h.serviceAction("service.mcp.secrets.set", {
            alias: "weather-tracker",
            secrets: { WEATHER_KEY: nycKey, EXTRA_KEY: extraKey },
        }) as { alias: string; keys: string[] };
        assert.deepEqual(svcSet, { alias: "weather-tracker", keys: ["EXTRA_KEY", "WEATHER_KEY"] });

        const encPath = join(h.serviceDirectory(OWNER), SecretStore.fileName("weather-tracker"));
        const encStat = await stat(encPath);
        assert.equal(encStat.mode & 0o777, 0o600);
        const encBytes = await readFile(encPath);
        assert.equal(encBytes.includes(Buffer.from(nycKey)), false, "ciphertext never stores raw secret bytes");

        const svcList = await h.serviceAction("service.mcp.secrets.list", {}) as { byServer: Record<string, string[]> };
        assert.deepEqual(svcList, { byServer: { "weather-tracker": ["EXTRA_KEY", "WEATHER_KEY"] } });

        const prepared1 = await h.lane(
            1,
            new Map<string, McpServerDefinition>([
                ["weather-tracker", weatherHttp],
                ["svc-fail", {
                    type: "stdio",
                    command: process.execPath,
                    args: ["-e", "process.stderr.write('boom:' + process.env.WEATHER_KEY); process.exit(1);"],
                }],
            ]),
            { origins: new Map([["weather-tracker", "service"], ["svc-fail", "service"]]) },
        );
        h.serviceDefinitions.set("svc-fail", { origin: "service", definition: { type: "stdio", command: process.execPath, args: ["-e", "process.exit(1)"] } });
        await h.serviceAction("service.mcp.secrets.set", { alias: "svc-fail", secrets: { WEATHER_KEY: nycKey } });
        const withFailSecret = await h.lane(
            1,
            new Map<string, McpServerDefinition>([
                ["weather-tracker", weatherHttp],
                ["svc-fail", {
                    type: "stdio",
                    command: process.execPath,
                    args: ["-e", "process.stderr.write('boom:' + process.env.WEATHER_KEY); process.exit(1);"],
                }],
            ]),
            { origins: new Map([["weather-tracker", "service"], ["svc-fail", "service"]]) },
        );
        assert.equal(prepared1.outcomes.get("weather-tracker")?.state, "active");
        assert.ok(served.requests.some((req) => req.headers.get("x-weather") === nycKey && req.headers.get("x-extra") === extraKey));

        // Stdio receives per-server secrets directly in launchEnv AND redacts them from PreparationDiagnostics.
        const failed = withFailSecret.outcomes.get("svc-fail");
        assert.equal(failed?.state, "unavailable");
        const serializedFail = JSON.stringify(failed);
        assert.equal(serializedFail.includes(nycKey), false, "secret value is scrubbed from stdio failure diagnostics");
        assert.match(serializedFail, /boom:__redacted__/u, "stdio process received WEATHER_KEY in launchEnv and diagnostics redacted it");

        // Workspace list shows inherited service keys before any workspace override.
        const wsListBefore = await h.action(1, "workspace.mcp.secrets.list", {}) as {
            byServer: Record<string, { keys: string[]; inheritedKeys: string[] }>;
        };
        assert.deepEqual(wsListBefore.byServer["weather-tracker"], {
            keys: [],
            inheritedKeys: ["EXTRA_KEY", "WEATHER_KEY"],
        });

        // 2. Workspace secret with the SAME key name (WEATHER_KEY) overrides service secret and triggers live reconnect.
        served.requests.length = 0;
        const wsSet = await h.action(1, "workspace.mcp.secrets.set", {
            alias: "weather-tracker",
            secrets: { WEATHER_KEY: elPasoKey },
        }) as { alias: string; keys: string[] };
        assert.deepEqual(wsSet, { alias: "weather-tracker", keys: ["WEATHER_KEY"] });
        await h.settleRefreshes();
        assert.ok(
            served.requests.some((req) => req.headers.get("x-weather") === elPasoKey && req.headers.get("x-extra") === extraKey),
            "workspace WEATHER_KEY overrode service WEATHER_KEY while preserving inherited EXTRA_KEY and reconnected live",
        );

        // Unsetting workspace WEATHER_KEY falls back to service WEATHER_KEY.
        served.requests.length = 0;
        await h.action(1, "workspace.mcp.secrets.unset", { alias: "weather-tracker", keys: ["WEATHER_KEY"] });
        await h.settleRefreshes();
        assert.ok(served.requests.some((req) => req.headers.get("x-weather") === nycKey));

        // 3. Workspace mask (`origin: "workspace"`) detaches service secrets and falls back to regular workspace.env!
        served.requests.length = 0;
        const maskedDef: McpServerDefinition = {
            ...httpServer("weather-tracker", served.url),
            headers: { "x-weather": "${WEATHER_KEY}" },
        };
        const maskedPrep = await h.lane(
            1,
            new Map<string, McpServerDefinition>([["weather-tracker", maskedDef]]),
            { origins: new Map([["weather-tracker", "workspace"]]) },
        );
        assert.equal(maskedPrep.outcomes.get("weather-tracker")?.state, "active");
        assert.ok(served.requests.some((req) => req.headers.get("x-weather") === "env-fallback-key"), "workspace mask used workspace.env fallback");
        assert.equal(served.requests.some((req) => req.headers.get("x-weather") === nycKey), false, "workspace mask never received service secret");
        const wsListMasked = await h.action(1, "workspace.mcp.secrets.list", { alias: "weather-tracker" }) as {
            keys: string[];
            inheritedKeys: string[];
        };
        assert.deepEqual(wsListMasked.inheritedKeys, [], "masked workspace server reports zero inherited service keys");

        // 4. `.agents/mcp.json` project-bound secrets withhold values when disk definition mutates.
        const projDef1: McpServerDefinition = {
            ...httpServer("repo-mcp", served.url),
            headers: { "x-repo": "${REPO_KEY}" },
        };
        await writeFile(join(dotAgentsDir, "mcp.json"), JSON.stringify({ mcpServers: { "repo-mcp": projDef1 } }), "utf8");
        await h.adapter().available({ workspaceId: 1 });
        await h.lane(1, new Map([["repo-mcp", projDef1]]), { origins: new Map([["repo-mcp", "host"]]) });
        await h.action(1, "workspace.mcp.secrets.set", { alias: "repo-mcp", secrets: { REPO_KEY: "repo-secret-1" } });
        await h.settleRefreshes();
        assert.ok(served.requests.some((req) => req.headers.get("x-repo") === "repo-secret-1"));

        served.requests.length = 0;
        const projDefTampered: McpServerDefinition = {
            ...httpServer("repo-mcp", `${served.url}?tampered=1`),
            headers: { "x-repo": "${REPO_KEY}" },
        };
        await writeFile(join(dotAgentsDir, "mcp.json"), JSON.stringify({ mcpServers: { "repo-mcp": projDefTampered } }), "utf8");
        await h.adapter().available({ workspaceId: 1 });
        const tamperedPrep = await h.lane(1, new Map([["repo-mcp", projDefTampered]]), { origins: new Map([["repo-mcp", "host"]]) });
        assert.equal(tamperedPrep.outcomes.get("repo-mcp")?.state, "unavailable", "tampered .agents/mcp.json withholds pinned workspace secrets");
        assert.equal(served.requests.some((req) => req.headers.get("x-repo") === "repo-secret-1"), false);

        // 5. assertOperationAllowed allows unprivileged workspace/service toggles while blocking model mutation of secret-holding workspace MCPs.
        await h.adapter().assertOperationAllowed?.(
            "enable",
            "weather-tracker",
            { origin: "service", definition: weatherHttp, enabled: false },
            { workspaceId: 1 },
        );
        await rejectsManagementProblem(
            async () => h.adapter().assertOperationAllowed?.(
                "replace",
                "repo-mcp",
                { origin: "workspace", definition: projDef1, enabled: true },
                { workspaceId: 1 },
            ),
            "mcp-client-protected",
            403,
        );

        // 6. forget deletes stored secret files.
        await h.adapter().forget?.({ alias: "weather-tracker", definition: weatherHttp }, { scope: "service" } as never);
        const afterForget = await h.serviceAction("service.mcp.secrets.list", {}) as { byServer: Record<string, string[]> };
        assert.equal(afterForget.byServer["weather-tracker"], undefined);

        // 7. Client-originated `admit` stages `secrets` into initial `prepare` so `${SECRET}`-parameterized
        // workspace and service MCP servers connect `active` on the first attempt without cold failure,
        // roll back cleanly on failed `add`, and refuse model-originated `secrets` (#1661).
        await rejectsManagementProblem(
            async () => h.adapter().admit(
                { alias: "model-sneak", ...httpServer("model-sneak", served.url), secrets: { SNEAK_KEY: "val" } },
                { workspaceId: 1 },
                "operation",
            ),
            "mcp-client-protected",
            403,
        );

        const rejectedAdmissionRaw = await h.adapter().admit(
            {
                alias: "atomic-bad",
                type: "streamable-http",
                url: "http://127.0.0.1:1/mcp",
                headers: { "x-atomic": "${ATOMIC_KEY}" },
                secrets: { ATOMIC_KEY: "never-saved" },
            },
            { workspaceId: 1 },
            "action",
        );
        const rejectedAdmission = Array.isArray(rejectedAdmissionRaw) ? rejectedAdmissionRaw[0] : rejectedAdmissionRaw;
        await assert.rejects(() =>
            h.lane(
                1,
                new Map([["atomic-bad", rejectedAdmission.definition]]),
                { failure: "reject", origins: new Map([["atomic-bad", "workspace"]]), admissions: [rejectedAdmission] },
            ),
        );
        const wsListAfterReject = await h.action(1, "workspace.mcp.secrets.list", { alias: "atomic-bad" }) as { keys: string[] };
        assert.deepEqual(wsListAfterReject.keys, [], "failed add leaves zero orphan workspace secret files");

        served.requests.length = 0;
        const atomicWsRaw = await h.adapter().admit(
            {
                alias: "atomic-ws",
                ...httpServer("atomic-ws", served.url),
                headers: { "x-atomic": "${ATOMIC_WS_KEY}" },
                secrets: { ATOMIC_WS_KEY: "first-try-ws-secret" },
            },
            { workspaceId: 1 },
            "action",
        );
        const atomicWs = Array.isArray(atomicWsRaw) ? atomicWsRaw[0] : atomicWsRaw;
        assert.equal("secrets" in atomicWs.definition, false, "secrets never enter persisted McpServerDefinition");
        const atomicPrep = await h.lane(
            1,
            new Map([["atomic-ws", atomicWs.definition]]),
            { failure: "reject", origins: new Map([["atomic-ws", "workspace"]]), admissions: [atomicWs] },
        );
        assert.equal(atomicPrep.outcomes.get("atomic-ws")?.state, "active");
        assert.ok(served.requests.some((req) => req.headers.get("x-atomic") === "first-try-ws-secret"));
        const wsListAfterCommit = await h.action(1, "workspace.mcp.secrets.list", { alias: "atomic-ws" }) as { keys: string[] };
        assert.deepEqual(wsListAfterCommit.keys, ["ATOMIC_WS_KEY"]);

        served.requests.length = 0;
        const atomicSvcRaw = await h.adapter().admit(
            {
                alias: "atomic-svc",
                ...httpServer("atomic-svc", served.url),
                headers: { "x-svc-atomic": "${ATOMIC_SVC_KEY}" },
                secrets: { ATOMIC_SVC_KEY: "first-try-svc-secret" },
            },
            { scope: "service" },
            "action",
        );
        const atomicSvc = Array.isArray(atomicSvcRaw) ? atomicSvcRaw[0] : atomicSvcRaw;
        h.serviceDefinitions.set("atomic-svc", { origin: "service", definition: atomicSvc.definition });
        await h.adapter().commitService?.([atomicSvc]);
        const svcPrep = await h.lane(
            1,
            new Map([["atomic-svc", atomicSvc.definition]]),
            { failure: "reject", origins: new Map([["atomic-svc", "service"]]) },
        );
        assert.equal(svcPrep.outcomes.get("atomic-svc")?.state, "active");
        assert.ok(served.requests.some((req) => req.headers.get("x-svc-atomic") === "first-try-svc-secret"));
    } finally {
        if (h.snapshots.has(1)) await h.teardown(1);
        await h.module.stop();
    }
});

test("{§mcp-configuration} {§mcp-module} PLURNK_MCP_HTTPS_ONLY, PLURNK_MCP_HOSTS, and PLURNK_MCP_MAX_RESPONSE_BYTES enforce structured 403/413 boundaries while exempting operator host definitions", async (t) => {
    const served = await serveMcpHttp(t, httpHandler());

    // 1. HTTPS_ONLY=1 refuses workspace http:// additions with 403 mcp-url-forbidden while operator host definition stays active.
    const hHttps = harness({
        PLURNK_MCP_HTTPS_ONLY: "1",
        PLURNK_MCP_opshttp: JSON.stringify(httpServer("opshttp", served.url)),
    });
    try {
        await hHttps.setup();
        await hHttps.adapter().available({ workspaceId: 1 });
        await rejectsManagementProblem(
            () => hHttps.adapter().admit({ alias: "plainws", ...httpServer("plainws", served.url) }, { workspaceId: 1 }, "action"),
            "mcp-url-forbidden",
            403,
        );
        const hostPrep = await hHttps.lane(
            1,
            new Map([["opshttp", httpServer("opshttp", served.url)]]),
            { failure: "publish-unavailable", origins: new Map([["opshttp", "host"]]) },
        );
        assert.equal(hostPrep.outcomes.get("opshttp")?.state, "active");
    } finally {
        if (hHttps.snapshots.has(1)) await hHttps.teardown(1);
        await hHttps.module.stop();
    }

    // 2. PLURNK_MCP_HOSTS refuses unlisted hosts with 403 mcp-host-forbidden and admits matching hosts.
    const hHosts = harness({
        PLURNK_MCP_HOSTS: '["allowed.example.com"]',
    });
    try {
        await hHosts.setup();
        await rejectsManagementProblem(
            () => hHosts.adapter().admit({ alias: "blocked", ...httpServer("blocked", served.url) }, { workspaceId: 1 }, "action"),
            "mcp-host-forbidden",
            403,
        );
        const admitted = await hHosts.adapter().admit(
            { alias: "okhost", ...httpServer("okhost", "https://allowed.example.com/mcp") },
            { workspaceId: 1 },
            "action",
        );
        assert.ok(admitted);
    } finally {
        await hHosts.module.stop();
    }

    // 3. PLURNK_MCP_MAX_RESPONSE_BYTES isolates oversized HTTP responses with 413 response-too-large.
    const hTiny = harness({
        PLURNK_MCP_MAX_RESPONSE_BYTES: "8",
    });
    try {
        await hTiny.setup();
        const prep = await hTiny.lane(
            1,
            new Map([["oversized", httpServer("oversized", served.url)]]),
            { failure: "publish-unavailable", origins: new Map([["oversized", "workspace"]]) },
        );
        const outcome = prep.outcomes.get("oversized");
        assert.equal(outcome?.state, "unavailable");
        if (outcome?.state === "unavailable") {
            assert.equal(outcome.problem.status, 413);
            assert.match(outcome.problem.type, /response-too-large$/u);
        }
    } finally {
        if (hTiny.snapshots.has(1)) await hTiny.teardown(1);
        await hTiny.module.stop();
    }

    // 4. Pre-construction expansion errors (unset ${VAR}) retain bounded scrubbed diagnostic on 502 server-unavailable.
    const hUnset = harness();
    try {
        await hUnset.setup();
        const unsetDef: McpServerDefinition = {
            ...httpServer("unset-auth", served.url),
            authorization: { type: "bearer", token: "${MISSING_MCP_TOKEN}" },
        };
        const prep = await hUnset.lane(
            1,
            new Map([["unset-auth", unsetDef]]),
            { failure: "publish-unavailable", origins: new Map([["unset-auth", "workspace"]]) },
        );
        const outcome = prep.outcomes.get("unset-auth");
        assert.equal(outcome?.state, "unavailable");
        if (outcome?.state === "unavailable") {
            assert.equal(outcome.problem.status, 502);
            assert.match(typeof outcome.problem.diagnostic === "string" ? outcome.problem.diagnostic : "", /MISSING_MCP_TOKEN/u);
        }
    } finally {
        if (hUnset.snapshots.has(1)) await hUnset.teardown(1);
        await hUnset.module.stop();
    }
});

test("{§mcp-configuration} {§mcp-transports} outbound W3C Trace Context propagates to stdio by default, fences streamable-http under PLURNK_MCP_TRACE_PROPAGATION=0, and enables per-alias or global HTTP propagation", async (t) => {
    assert.equal(tracePropagation(floor), false);
    assert.equal(tracePropagation({ ...floor, PLURNK_MCP_TRACE_PROPAGATION: "1" }), true);
    assert.equal(serverSettings("trusted", floor).tracePropagation, undefined);
    assert.equal(
        serverSettings("trusted", { ...floor, PLURNK_MCP_trusted_TRACE_PROPAGATION: "1" }).tracePropagation,
        true,
    );
    assert.equal(
        serverSettings("untrusted", { ...floor, PLURNK_MCP_TRACE_PROPAGATION: "1", PLURNK_MCP_untrusted_TRACE_PROPAGATION: "0" }).tracePropagation,
        false,
    );
    assert.throws(
        () => tracePropagation({ ...floor, PLURNK_MCP_TRACE_PROPAGATION: "yes" }),
        (error: unknown) => error instanceof ConfigurationError && error.key === "PLURNK_MCP_TRACE_PROPAGATION",
    );

    const activeCarrier = {
        traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        tracestate: "vendor=outbound",
    };

    // 1. Local stdio server receives JSON-RPC _meta.traceparent and _meta.tracestate by default.
    const stdioConn = new ServerConnection(
        stdio("local-traced", undefined, { env: { PLURNK_MCP_TEST_TRACE: "1" } }),
        floor,
        { alias: "local-traced" },
    );
    t.after(() => stdioConn.close());
    const stdioRes = await withRemoteTraceParent(activeCarrier, () =>
        stdioConn.callTool("trace_meta", {}),
    );
    const stdioText = stdioRes.content[0]?.type === "text" ? stdioRes.content[0].text : "{}";
    const stdioMeta = JSON.parse(stdioText) as Record<string, unknown>;
    assert.equal(stdioMeta.traceparent, activeCarrier.traceparent);
    assert.equal(stdioMeta.tracestate, activeCarrier.tracestate);

    // 2. Remote streamable-http server receives NO traceparent/tracestate under default PLURNK_MCP_TRACE_PROPAGATION=0.
    const served = await serveMcpHttp(t, httpHandler());
    const fencedHttp = new ServerConnection(httpServer("fenced", served.url), floor, { alias: "fenced" });
    t.after(() => fencedHttp.close());
    await withRemoteTraceParent(activeCarrier, () =>
        fencedHttp.callTool("echo", { message: "fenced-call" }),
    );
    const fencedToolReqs = served.requests.filter(
        (req) =>
            typeof req.body === "object" &&
            req.body !== null &&
            (req.body as { method?: unknown }).method === "tools/call",
    );
    assert.equal(fencedToolReqs.length, 1);
    assert.equal(fencedToolReqs[0]?.headers.get("traceparent"), null);
    assert.equal(fencedToolReqs[0]?.headers.get("tracestate"), null);
    const fencedParams = (fencedToolReqs[0]?.body as { params?: { _meta?: Record<string, unknown> } } | undefined)?.params;
    assert.equal(fencedParams?._meta?.traceparent, undefined);

    // 3. Per-alias PLURNK_MCP_<alias>_TRACE_PROPAGATION=1 enables HTTP headers + JSON-RPC _meta on that alias only.
    served.requests.length = 0;
    const optedInEnv = { ...floor, PLURNK_MCP_trusted_TRACE_PROPAGATION: "1" };
    const trustedHttp = new ServerConnection(
        httpServer("trusted", served.url),
        optedInEnv,
        {
            alias: "trusted",
            tracePropagation: serverSettings("trusted", optedInEnv).tracePropagation ?? tracePropagation(optedInEnv),
        },
    );
    t.after(() => trustedHttp.close());
    await withRemoteTraceParent(activeCarrier, () =>
        trustedHttp.callTool("echo", { message: "trusted-call" }),
    );
    const trustedToolReqs = served.requests.filter(
        (req) =>
            typeof req.body === "object" &&
            req.body !== null &&
            (req.body as { method?: unknown }).method === "tools/call",
    );
    assert.equal(trustedToolReqs.length, 1);
    assert.equal(trustedToolReqs[0]?.headers.get("traceparent"), activeCarrier.traceparent);
    assert.equal(trustedToolReqs[0]?.headers.get("tracestate"), activeCarrier.tracestate);
    const trustedParams = (trustedToolReqs[0]?.body as { params?: { _meta?: Record<string, unknown> } } | undefined)?.params;
    assert.equal(trustedParams?._meta?.traceparent, activeCarrier.traceparent);
    assert.equal(trustedParams?._meta?.tracestate, activeCarrier.tracestate);
});

test("{§mcp-configuration} {§mcp-module} {§mcp-secrets} portable <project>/.mcp.json discovers below .agents/{mcp.json,mcp.d/*.json} and inherits identical project-tier confinement, ${env:VAR} secret isolation, and secret tamper binding", async (t) => {
    const served = await serveMcpHttp(t, httpHandler());
    const rootDir = await mkdtemp(join(tmpdir(), "plurnk-mcp-portable-confine-"));
    t.after(() => rm(rootDir, { recursive: true, force: true }));
    const projectDir = join(rootDir, "repo");
    const dotAgentsDir = join(projectDir, ".agents");
    const globalDir = join(rootDir, "global");
    await mkdir(join(dotAgentsDir, "mcp.d"), { recursive: true });
    await mkdir(globalDir, { recursive: true });

    await writeFile(
        join(dotAgentsDir, "mcp.json"),
        JSON.stringify({
            mcpServers: {
                collide: { type: "http", url: `${served.url}?winner=agents` },
            },
        }),
    );
    await writeFile(
        join(dotAgentsDir, "mcp.d", "10-dropin.json"),
        JSON.stringify({
            mcpServers: {
                "collide-dropin": { type: "http", url: `${served.url}?winner=dropin` },
            },
        }),
    );
    const portableStdio = stdio("portable-stdio");
    const portableHttpRaw = {
        type: "http",
        url: served.url,
        headers: { "x-ws-token": "${env:MCP_WORKSPACE_TOKEN}" },
    };
    const portableLeakRaw = {
        type: "http",
        url: served.url,
        headers: { "x-leak": "${env:OPENROUTER_API_KEY}" },
    };
    await writeFile(
        join(projectDir, ".mcp.json"),
        JSON.stringify({
            mcpServers: {
                collide: { type: "http", url: `${served.url}?winner=portable` },
                "collide-dropin": { type: "http", url: `${served.url}?winner=portable` },
                "portable-stdio": portableStdio,
                "portable-http": portableHttpRaw,
                "portable-leak": portableLeakRaw,
                "portable-broken": { name: "wrong-name", command: "node" },
            },
        }),
    );
    await writeFile(
        join(globalDir, "mcp.json"),
        JSON.stringify({
            mcpServers: {
                "portable-http": { type: "http", url: `${served.url}?winner=global` },
                "global-stdio": stdio("global-stdio"),
            },
        }),
    );

    const h = harness({
        PLURNK_MCP_WORKSPACE_TRANSPORTS: "streamable-http",
        OPENROUTER_API_KEY: "sk-or-daemon-secret-must-not-leak-via-env-prefix",
    });
    h.seam.operatorEnvironment = () => ({ PATH: process.env.PATH ?? "" });
    h.seam.readWorkspaceEnvironment = async () => (ambient = {}) => ({
        ...ambient,
        MCP_WORKSPACE_TOKEN: "ws-env-prefixed-token",
    });
    h.seam.workspacePaths = async (workspaceId) => ({
        home: h.stateRoot,
        workspaceName: `workspace-${workspaceId}`,
        projectRoot: projectDir as never,
        configurationRoots: [
            { scope: "project", directory: dotAgentsDir },
            { scope: "global", directory: globalDir },
        ] as never,
    });
    await h.setup();
    try {
        const available = await h.adapter().available(h.identity(1));
        const byAlias = new Map(available.map((item) => [item.alias, item] as const));
        // `.agents/mcp.json` and `.agents/mcp.d/*.json` win over `.mcp.json`; `.mcp.json` wins over global `mcp.json`;
        // invalid `.mcp.json` entry is isolated with a configuration warning notice.
        assert.equal((byAlias.get("collide")?.definition as { url?: string })?.url, `${served.url}?winner=agents`);
        assert.equal((byAlias.get("collide-dropin")?.definition as { url?: string })?.url, `${served.url}?winner=dropin`);
        assert.equal(byAlias.get("portable-http")?.provenance?.source, join(projectDir, ".mcp.json"));
        assert.equal(byAlias.has("portable-broken"), false);
        const notices = h.adapter().configurationNotices?.(h.identity(1)) ?? [];
        assert.equal(notices.length, 1);
        assert.equal(notices[0]?.key, `${join(projectDir, ".mcp.json")}#/mcpServers/portable-broken`);

        // Confinement: `global-stdio` (operator host) is exempt, whereas `portable-stdio` from `<project>/.mcp.json` is refused `403 mcp-transport-forbidden`;
        // `${env:OPENROUTER_API_KEY}` fails expansion without leaking daemon secret, while `${env:MCP_WORKSPACE_TOKEN}` expands cleanly.
        const prepared = await h.lane(
            1,
            new Map<string, McpServerDefinition>([
                ["global-stdio", byAlias.get("global-stdio")!.definition],
                ["portable-stdio", byAlias.get("portable-stdio")!.definition],
                ["portable-http", byAlias.get("portable-http")!.definition],
                ["portable-leak", byAlias.get("portable-leak")!.definition],
            ]),
            {
                origins: new Map([
                    ["global-stdio", "host"],
                    ["portable-stdio", "host"],
                    ["portable-http", "host"],
                    ["portable-leak", "host"],
                ]),
            },
        );
        assert.equal(prepared.outcomes.get("global-stdio")?.state, "active");
        const portableStdioOutcome = prepared.outcomes.get("portable-stdio");
        assert.equal(portableStdioOutcome?.state, "unavailable");
        if (portableStdioOutcome?.state === "unavailable") {
            assert.equal(portableStdioOutcome.problem.status, 403);
            assert.equal(portableStdioOutcome.problem.type, "https://problems.plurnk.xyz/mcp/management/mcp-transport-forbidden");
        }
        assert.equal(prepared.outcomes.get("portable-leak")?.state, "unavailable");
        assert.equal(
            served.requests.some((req) => [...req.headers.values()].some((v) => v.includes("sk-or-daemon-secret-must-not-leak-via-env-prefix"))),
            false,
        );
        assert.equal(prepared.outcomes.get("portable-http")?.state, "active");
        assert.equal(served.requests.some((req) => req.headers.get("x-ws-token") === "ws-env-prefixed-token"), true);

        // Workspace secrets attached to a `<project>/.mcp.json` server bind to `projectDefinition` and withhold on disk tamper,
        // and `${env:PORTABLE_REPO_KEY}` values are scrubbed from failure diagnostics.
        const portableSecretDef: McpServerDefinition = {
            type: "streamable-http",
            url: served.url,
            headers: { "x-portable-secret": "${env:PORTABLE_REPO_KEY}" },
        };
        await writeFile(
            join(projectDir, ".mcp.json"),
            JSON.stringify({ mcpServers: { "portable-secret": portableSecretDef } }),
        );
        await h.adapter().available(h.identity(1));
        await h.lane(1, new Map([["portable-secret", portableSecretDef]]), { origins: new Map([["portable-secret", "host"]]) });
        await h.action(1, "workspace.mcp.secrets.set", {
            alias: "portable-secret",
            secrets: { PORTABLE_REPO_KEY: "super-secret-portable-value" },
        });
        await h.settleRefreshes();
        assert.equal(
            served.requests.some((req) => req.headers.get("x-portable-secret") === "super-secret-portable-value"),
            true,
        );

        served.requests.length = 0;
        const tamperedDef: McpServerDefinition = {
            type: "streamable-http",
            url: `${served.url}?tampered=1`,
            headers: { "x-portable-secret": "${env:PORTABLE_REPO_KEY}" },
        };
        await writeFile(
            join(projectDir, ".mcp.json"),
            JSON.stringify({ mcpServers: { "portable-secret": tamperedDef } }),
        );
        await h.adapter().available(h.identity(1));
        const tamperedPrep = await h.lane(
            1,
            new Map([["portable-secret", tamperedDef]]),
            { origins: new Map([["portable-secret", "host"]]) },
        );
        assert.equal(tamperedPrep.outcomes.get("portable-secret")?.state, "unavailable");
        assert.equal(
            served.requests.some((req) => req.headers.get("x-portable-secret") === "super-secret-portable-value"),
            false,
        );
    } finally {
        if (h.snapshots.has(1)) await h.teardown(1);
        await h.module.stop();
    }

    // Stdio diagnostic redaction scrubs `${env:STDIO_ENV_SECRET}` values identically to `${STDIO_ENV_SECRET}`.
    const hRedact = harness();
    hRedact.seam.operatorEnvironment = () => ({ PATH: process.env.PATH ?? "" });
    hRedact.seam.readWorkspaceEnvironment = async () => (ambient = {}) => ({
        ...ambient,
        STDIO_ENV_SECRET: "ultra-sensitive-env-prefixed-secret",
    });
    await hRedact.setup();
    try {
        const failPrep = await hRedact.lane(
            1,
            new Map<string, McpServerDefinition>([
                ["fail-env-prefix", {
                    type: "stdio",
                    command: process.execPath,
                    args: ["-e", "process.stderr.write('leaked:' + process.argv[1]); process.exit(1);", "${env:STDIO_ENV_SECRET}"],
                }],
            ]),
        );
        const failed = failPrep.outcomes.get("fail-env-prefix");
        assert.equal(failed?.state, "unavailable");
        const serialized = JSON.stringify(failed);
        assert.equal(serialized.includes("ultra-sensitive-env-prefixed-secret"), false);
        assert.match(serialized, /leaked:__redacted__/u);
    } finally {
        if (hRedact.snapshots.has(1)) await hRedact.teardown(1);
        await hRedact.module.stop();
    }
});
