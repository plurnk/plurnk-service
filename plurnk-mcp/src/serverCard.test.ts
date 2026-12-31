import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
    Problems,
    isRecord,
    type ApplicationPersonaProjection,
    type CredentialAuthority,
    type FunctionalityCandidate,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort, HttpRouteHandler } from "@plurnk/plurnk-contracts/port";
import { harness } from "../test/module-harness.ts";
import McpServerModule from "./McpServerModule.ts";
import {
    AI_CATALOG_MEDIA_TYPE,
    AI_CATALOG_WELL_KNOWN_PATH,
    MCP_SERVER_CARD_MEDIA_TYPE,
    MCP_SERVER_CARD_SCHEMA_URI,
    PLURNK_SERVER_CARD_NAME,
    SUPPORTED_MCP_HTTP_PROTOCOL_VERSIONS,
    discoverMcpServerCards,
    resolveServerCardDefinitionInput,
    resolveTrustedRemoteExtensionsInfo,
    serverCardCandidates,
    validateAiCatalog,
    validateMcpServerCard,
    type McpServerCard,
    type ServerCardExtensionsInfo,
} from "./serverCard.ts";

const SAMPLE_EXTENSIONS_INFO: ServerCardExtensionsInfo = {
    "io.modelcontextprotocol/events": {
        webhooks: {
            signingKeys: {
                keys: [
                    {
                        kty: "OKP",
                        crv: "Ed25519",
                        kid: "2026-10",
                        x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
                    },
                ],
            },
            egressIpRanges: ["203.0.113.0/24", "2001:db8::/32"],
        },
    },
};

const startHttpFixture = async (
    t: TestContext,
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ readonly port: number; readonly baseUrl: string }> => {
    const srv = createServer((req, res) => {
        void handler(req, res);
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const { port } = srv.address() as AddressInfo;
    t.after(async () => {
        srv.closeIdleConnections();
        srv.closeAllConnections();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
    });
    return { port, baseUrl: `http://127.0.0.1:${port}` };
};

test("{§mcp-server-card} validateMcpServerCard and validateAiCatalog enforce upstream SEP-2127 schema, length, URI, version-range, and MetaObject key rules", () => {
    const validCard = {
        $schema: MCP_SERVER_CARD_SCHEMA_URI,
        name: "example-org/with-extensions-info",
        version: "1.0.0",
        title: "Example Events Server",
        description: "Server Card whose remote publishes extension information.",
        websiteUrl: "https://mcp.example.com/docs",
        repository: {
            source: "github",
            url: "https://github.com/example-org/mcp-events",
            subfolder: "packages/server",
        },
        icons: [
            {
                src: "https://mcp.example.com/icon.png",
                mimeType: "image/png",
                sizes: ["64x64"],
                theme: "dark",
            },
        ],
        remotes: [
            {
                type: "streamable-http",
                url: "https://mcp.example.com/mcp",
                supportedProtocolVersions: ["2026-07-28"],
                extensionsInfo: SAMPLE_EXTENSIONS_INFO,
            },
        ],
        _meta: {
            "acme.com/tier": "gold",
            localTag: true,
        },
    };
    const res = validateMcpServerCard(validCard);
    assert.equal(res.ok, true);

    const invalidSpecimens: ReadonlyArray<{ readonly label: string; readonly doc: unknown }> = [
        {
            label: "wrong $schema URL",
            doc: { ...validCard, $schema: "https://static.modelcontextprotocol.io/schemas/v0/server-card.schema.json" },
        },
        {
            label: "name missing reverse-DNS slash",
            doc: { ...validCard, name: "plurnk" },
        },
        {
            label: "name with two slashes",
            doc: { ...validCard, name: "xyz.plurnk/mcp/extra" },
        },
        {
            label: "description exceeding 100 chars",
            doc: { ...validCard, description: "x".repeat(101) },
        },
        {
            label: "empty description",
            doc: { ...validCard, description: "" },
        },
        {
            label: "title exceeding 100 chars",
            doc: { ...validCard, title: "t".repeat(101) },
        },
        {
            label: "semver range in version",
            doc: { ...validCard, version: "^1.2.3" },
        },
        {
            label: "wildcard version range",
            doc: { ...validCard, version: "1.x" },
        },
        {
            label: "invalid websiteUrl URI",
            doc: { ...validCard, websiteUrl: "not a uri" },
        },
        {
            label: "unprefixed extensionsInfo key",
            doc: {
                ...validCard,
                remotes: [
                    {
                        type: "streamable-http",
                        url: "https://mcp.example.com/mcp",
                        extensionsInfo: { unprefixedKey: {} },
                    },
                ],
            },
        },
        {
            label: "invalid _meta key prefix",
            doc: {
                ...validCard,
                _meta: { "123invalid/key": "bad" },
            },
        },
        {
            label: "remote URL neither http(s) nor {template}",
            doc: {
                ...validCard,
                remotes: [{ type: "streamable-http", url: "ftp://mcp.example.com/mcp" }],
            },
        },
    ];

    for (const specimen of invalidSpecimens) {
        const check = validateMcpServerCard(specimen.doc);
        assert.equal(check.ok, false, `expected '${specimen.label}' to fail validation`);
    }

    assert.equal(
        validateAiCatalog({
            specVersion: "1.0",
            entries: [
                {
                    identifier: "urn:air:example.com:mcp:weather",
                    type: MCP_SERVER_CARD_MEDIA_TYPE,
                    url: "https://example.com/mcp/server-card",
                },
                {
                    identifier: "urn:air:example.com:other:ignored",
                    type: "application/other+json",
                },
            ],
        }).ok,
        true,
    );
    assert.equal(
        validateAiCatalog({
            specVersion: "1.0",
            entries: [
                {
                    identifier: "urn:air:example.com:mcp:both",
                    type: MCP_SERVER_CARD_MEDIA_TYPE,
                    url: "https://example.com/mcp/server-card",
                    data: validCard,
                },
            ],
        }).ok,
        false,
        "an entry with both url and inline data violates AI Catalog one-of rule",
    );
    assert.equal(
        validateAiCatalog({
            specVersion: "1.0",
            entries: [
                {
                    identifier: "urn:air:example.com:mcp:neither",
                    type: MCP_SERVER_CARD_MEDIA_TYPE,
                },
            ],
        }).ok,
        false,
        "an entry with neither url nor data violates AI Catalog one-of rule",
    );
});

test("{§mcp-server-card} {§mcp-http-server} inbound /.well-known/ai-catalog.json and /mcp[/<workspace>[/<session>]]/server-card serve valid SEP-2127 documents with ETag/304, CORS, and auth isolation", async (t) => {
    let activateCalls = 0;
    const routes = new Map<string, HttpRouteHandler>();
    let boundPort = 0;
    let authEnabled = false;

    const personas: readonly ApplicationPersonaProjection[] = [
        {
            name: "reviewer",
            title: "Security Reviewer",
            description:
                "Audits critical authentication boundaries, OAuth 2.1 token exchange flows, and webhook cryptographic signatures across all repositories.",
            body: "Audit carefully.",
            source: "persona://reviewer/PERSONA.md",
        },
    ];

    const credentials: CredentialAuthority = {
        publish: () => {},
        face: () =>
            !authEnabled
                ? null
                : {
                      issuer: () => `http://127.0.0.1:${boundPort}`,
                      scopesSupported: ["openid", "session:vault", "files:read:vault", "acp"],
                      verify: async (token) => {
                          if (token === "vault-session-tok") {
                              return {
                                  subject: "alice",
                                  scopes: ["openid", "session:vault"],
                                  expiresAt: Date.now() + 60_000,
                              };
                          }
                          if (token === "vault-files-tok") {
                              return {
                                  subject: "bob",
                                  scopes: ["openid", "files:read:vault"],
                                  expiresAt: Date.now() + 60_000,
                              };
                          }
                          return null;
                      },
                  },
        verify: async (token) => {
            if (!authEnabled) return null;
            if (token === "vault-session-tok") {
                return { subject: "alice", scopes: ["openid", "session:vault"], expiresAt: Date.now() + 60_000 };
            }
            if (token === "vault-files-tok") {
                return { subject: "bob", scopes: ["openid", "files:read:vault"], expiresAt: Date.now() + 60_000 };
            }
            return null;
        },
    };

    const notFound = (slug: string, detail: string): Error => {
        const err = new Error(detail);
        Object.assign(err, { problem: Problems.create("engine:workspace", slug, 404, detail) });
        return err;
    };

    const seam = {
        credentials,
        httpAddress: () => ({ host: "127.0.0.1", port: boundPort }),
        registerHttpRoute: (prefix: string, handler: HttpRouteHandler) => {
            routes.set(prefix, handler);
        },
        subscribeToEvents: () => () => {},
        listModuleActions: () => [
            { name: "workspace.config.list", scope: "workspace", inputSchema: {}, outputSchema: {} },
        ],
        invokeModuleAction: async (name: string) =>
            name === "workspace.config.list"
                ? { scope: "workspace", entries: [{ key: "PLURNK_PERSONA", value: "reviewer" }], allowlist: [] }
                : {},
        listWorkspaces: async () => [
            { id: 1, name: "vault", archived: false, projectRoot: null, projectLabel: "Secret Vault" },
        ],
        listPersonas: async () => personas,
        attachWorkspace: async (req: { workspaceId?: number; name?: string }) => {
            if (req.workspaceId === 1 || req.name === "vault") {
                return { workspaceId: 1, workspaceName: "vault", projectRoot: null, projectLabel: "Secret Vault" };
            }
            throw notFound("workspace-not-found", `Workspace '${req.name ?? req.workspaceId}' not found.`);
        },
        activateWorkspace: async () => {
            activateCalls += 1;
        },
        readSession: async (req: { workspaceId: number; identity: { id?: number; name?: string } }) => {
            if (req.workspaceId !== 1) return null;
            if (req.identity.name === "audit" || req.identity.id === 2) {
                return {
                    id: 2,
                    name: "audit",
                    createdAt: "2026-12-31T00:00:00.000Z",
                    origin: "model" as const,
                    owner: "_plurnk",
                    parentSessionId: null,
                    kind: "root" as const,
                    lifecycle: "idle" as const,
                    archivedAt: null,
                    title: "Release Security Audit",
                    persona: "reviewer",
                    capabilityScope: [],
                };
            }
            if (req.identity.name === "_plurnk" || req.identity.id === 1) {
                return {
                    id: 1,
                    name: "_plurnk",
                    createdAt: "2026-12-31T00:00:00.000Z",
                    origin: "_plurnk" as const,
                    owner: "_plurnk",
                    parentSessionId: null,
                    kind: "root" as const,
                    lifecycle: "idle" as const,
                    archivedAt: null,
                    title: null,
                    persona: null,
                    capabilityScope: null,
                };
            }
            return null;
        },
    } as unknown as ApplicationPort;

    const mod = McpServerModule.create({
        allowOrigin: "*",
        extensionsInfo: SAMPLE_EXTENSIONS_INFO,
    });
    mod.start(seam);
    t.after(() => mod.close());

    const httpSrv = await startHttpFixture(t, (req, res) => {
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        const prefix = [...routes.keys()]
            .toSorted((a, b) => b.length - a.length)
            .find((candidate) => pathname === candidate || pathname.startsWith(`${candidate}/`));
        const handler = prefix !== undefined ? routes.get(prefix) : undefined;
        if (handler === undefined) {
            res.writeHead(404).end();
            return;
        }
        void handler(req, res);
    });
    boundPort = httpSrv.port;

    // 1. /.well-known/ai-catalog.json serves valid AI Catalog with CORS, ETag, 304, HEAD, 405, and 404 subpath refusal
    const catalogPreflight = await fetch(`${httpSrv.baseUrl}${AI_CATALOG_WELL_KNOWN_PATH}`, { method: "OPTIONS" });
    assert.equal(catalogPreflight.status, 204);
    assert.equal(catalogPreflight.headers.get("access-control-allow-origin"), "*");
    assert.equal(catalogPreflight.headers.get("access-control-expose-headers"), "ETag");
    assert.match(catalogPreflight.headers.get("access-control-allow-headers") ?? "", /if-none-match/iu);

    const catalogRes = await fetch(`${httpSrv.baseUrl}${AI_CATALOG_WELL_KNOWN_PATH}`);
    assert.equal(catalogRes.status, 200);
    assert.equal(catalogRes.headers.get("content-type"), `${AI_CATALOG_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(catalogRes.headers.get("cache-control"), "public, max-age=3600");
    const catalogEtag = catalogRes.headers.get("etag");
    assert.ok(catalogEtag !== null && catalogEtag.startsWith('"') && catalogEtag.endsWith('"'));
    const catalogJson: unknown = await catalogRes.json();
    const validatedCatalog = validateAiCatalog(catalogJson);
    if (!validatedCatalog.ok) {
        assert.fail(validatedCatalog.error);
    }
    assert.deepEqual(validatedCatalog.catalog, {
        specVersion: "1.0",
        entries: [
            {
                identifier: "urn:air:127.0.0.1:mcp:plurnk",
                type: MCP_SERVER_CARD_MEDIA_TYPE,
                url: `${httpSrv.baseUrl}/mcp/server-card`,
            },
        ],
    });

    const catalog304 = await fetch(`${httpSrv.baseUrl}${AI_CATALOG_WELL_KNOWN_PATH}`, {
        headers: { "if-none-match": `W/${catalogEtag}` },
    });
    assert.equal(catalog304.status, 304);
    assert.equal(await catalog304.text(), "");

    const catalogHead = await fetch(`${httpSrv.baseUrl}${AI_CATALOG_WELL_KNOWN_PATH}`, { method: "HEAD" });
    assert.equal(catalogHead.status, 200);
    assert.equal(await catalogHead.text(), "");

    const catalogPost = await fetch(`${httpSrv.baseUrl}${AI_CATALOG_WELL_KNOWN_PATH}`, { method: "POST" });
    assert.equal(catalogPost.status, 405);
    assert.equal(catalogPost.headers.get("allow"), "GET, HEAD, OPTIONS");

    const catalogSubpath = await fetch(`${httpSrv.baseUrl}${AI_CATALOG_WELL_KNOWN_PATH}/extra`);
    assert.equal(catalogSubpath.status, 404);

    // 2. Unauthenticated solo mode: /mcp/server-card, /mcp/vault/server-card, and /mcp/vault/audit/server-card validate against SEP-2127 schema, bound >100-char description, and never call activateWorkspace
    for (const [cardPath, expectedRemotePath, expectedTitle] of [
        ["/mcp/server-card", "/mcp", "Security Reviewer"],
        ["/mcp/vault/server-card", "/mcp/vault", "Security Reviewer"],
        ["/mcp/vault/audit/server-card", "/mcp/vault/audit", "Release Security Audit"],
    ] as const) {
        const res = await fetch(`${httpSrv.baseUrl}${cardPath}`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("content-type"), `${MCP_SERVER_CARD_MEDIA_TYPE}; charset=utf-8`);
        assert.equal(res.headers.get("cache-control"), "public, max-age=3600");
        assert.equal(res.headers.get("access-control-expose-headers"), "ETag");
        const etag = res.headers.get("etag")!;
        assert.ok(etag.length > 2);
        const rawCard: unknown = await res.json();
        const check = validateMcpServerCard(rawCard);
        if (!check.ok) {
            assert.fail(`expected ${cardPath} to validate cleanly: ${check.error}`);
        }
        assert.equal(check.card.name, PLURNK_SERVER_CARD_NAME);
        assert.equal(check.card.title, expectedTitle);
        assert.ok(check.card.description.length <= 100 && check.card.description.endsWith("…"));
        assert.deepEqual(check.card.remotes, [
            {
                type: "streamable-http",
                url: `${httpSrv.baseUrl}${expectedRemotePath}`,
                supportedProtocolVersions: [...SUPPORTED_MCP_HTTP_PROTOCOL_VERSIONS],
                extensionsInfo: SAMPLE_EXTENSIONS_INFO,
            },
        ]);
        assert.equal("tools" in (rawCard as Record<string, unknown>), false, "Server Cards never enumerate primitives");

        const notModified = await fetch(`${httpSrv.baseUrl}${cardPath}`, {
            headers: { "if-none-match": etag },
        });
        assert.equal(notModified.status, 304);
    }
    assert.equal(activateCalls, 0, "Server Card discovery must never warm or activate cold workspaces");

    // Reserved `_plurnk` session, missing numeric ID, unsupported method, and >3-segment routes fail cleanly
    assert.equal((await fetch(`${httpSrv.baseUrl}/mcp/vault/_plurnk/server-card`)).status, 400);
    assert.equal((await fetch(`${httpSrv.baseUrl}/mcp/999/server-card`)).status, 404);
    assert.equal((await fetch(`${httpSrv.baseUrl}/mcp/a/b/c/server-card`)).status, 404);
    assert.equal((await fetch(`${httpSrv.baseUrl}/mcp/%E0%A4%A/server-card`)).status, 400);
    const cardPost = await fetch(`${httpSrv.baseUrl}/mcp/server-card`, { method: "POST" });
    assert.equal(cardPost.status, 405);
    assert.equal(cardPost.headers.get("allow"), "GET, HEAD, OPTIONS");

    // 3. Authenticated multi-tenant mode (`seam.credentials.face() !== null`):
    //    - Unauthenticated `GET /mcp/server-card` succeeds for pre-connection discovery WITHOUT leaking private workspace/persona titles!
    //    - Scoped `/mcp/vault/server-card` and `/mcp/vault/audit/server-card` require valid bearer tokens & capability scopes and emit `Cache-Control: private, no-cache`.
    authEnabled = true;
    const publicRootRes = await fetch(`${httpSrv.baseUrl}/mcp/server-card`);
    assert.equal(publicRootRes.status, 200);
    assert.equal(publicRootRes.headers.get("cache-control"), "public, max-age=3600");
    assert.equal(publicRootRes.headers.get("vary"), "Authorization");
    const publicRootCard = (await publicRootRes.json()) as McpServerCard;
    assert.equal(validateMcpServerCard(publicRootCard).ok, true);
    assert.equal(publicRootCard.title, "Plurnk", "unauthenticated root Server Card must not leak private workspace persona titles");
    assert.doesNotMatch(publicRootCard.description, /authentication boundaries/u);

    // Invalid bearer token on root `/mcp/server-card` still rejects 401
    assert.equal(
        (await fetch(`${httpSrv.baseUrl}/mcp/server-card`, { headers: { authorization: "Bearer bad" } })).status,
        401,
    );

    // Unauthenticated scoped `/mcp/vault/server-card` rejects 401 with WWW-Authenticate
    const unauthScoped = await fetch(`${httpSrv.baseUrl}/mcp/vault/server-card`);
    assert.equal(unauthScoped.status, 401);
    assert.match(unauthScoped.headers.get("www-authenticate") ?? "", /^Bearer /u);

    // `files:read:vault` token can inspect `/mcp/vault/server-card` (200 private, no-cache) but NOT session-pinned `/mcp/vault/audit/server-card` (403)
    const filesScoped = await fetch(`${httpSrv.baseUrl}/mcp/vault/server-card`, {
        headers: { authorization: "Bearer vault-files-tok" },
    });
    assert.equal(filesScoped.status, 200);
    assert.equal(filesScoped.headers.get("cache-control"), "private, no-cache");
    assert.equal(filesScoped.headers.get("vary"), "Authorization");
    assert.equal(((await filesScoped.json()) as McpServerCard).title, "Security Reviewer");

    const filesPinnedRefusal = await fetch(`${httpSrv.baseUrl}/mcp/vault/audit/server-card`, {
        headers: { authorization: "Bearer vault-files-tok" },
    });
    assert.equal(filesPinnedRefusal.status, 403);

    const sessionPinnedOk = await fetch(`${httpSrv.baseUrl}/mcp/vault/audit/server-card`, {
        headers: { authorization: "Bearer vault-session-tok" },
    });
    assert.equal(sessionPinnedOk.status, 200);
    assert.equal(((await sessionPinnedOk.json()) as McpServerCard).title, "Release Security Audit");
});

test("{§mcp-server-card} resolveTrustedRemoteExtensionsInfo enforces SEP-2127 same-origin + HTTPS + no-redirect + non-inline security rule", () => {
    const remoteHttps = "https://mcp.example.com/mcp";

    // 1. Direct HTTPS fetch from the exact same origin -> TRUSTED
    assert.deepEqual(
        resolveTrustedRemoteExtensionsInfo(remoteHttps, SAMPLE_EXTENSIONS_INFO, {
            kind: "fetched",
            cardUrl: "https://mcp.example.com/mcp/server-card",
        }),
        SAMPLE_EXTENSIONS_INFO,
    );

    // 2. Variable-substituted remote URL resolving to the same HTTPS origin -> TRUSTED
    const templatedCard: McpServerCard = {
        $schema: MCP_SERVER_CARD_SCHEMA_URI,
        name: "com.example/templated",
        version: "2.1.0",
        description: "Templated endpoint on same HTTPS origin.",
        remotes: [
            {
                type: "streamable-http",
                url: "https://{region}.example.com/mcp",
                variables: {
                    region: { default: "us" },
                },
                headers: [
                    {
                        name: "X-Region",
                        value: "{region}",
                    },
                    {
                        name: "X-Api-Key",
                        isRequired: true,
                        isSecret: true,
                    },
                ],
                extensionsInfo: SAMPLE_EXTENSIONS_INFO,
            },
        ],
    };
    const sameOriginTemplated = serverCardCandidates(templatedCard, {
        kind: "fetched",
        cardUrl: "https://us.example.com/cards/templated.json",
    });
    assert.equal(sameOriginTemplated.length, 1);
    assert.deepEqual(sameOriginTemplated[0]?.definition, {
        type: "streamable-http",
        url: "https://us.example.com/mcp",
        headers: { "X-Region": "us" },
    });
    assert.match(sameOriginTemplated[0]?.summary ?? "", /Needs the X-Api-Key header\./u);
    assert.deepEqual(
        (sameOriginTemplated[0]?.detail as { extensionsInfo?: unknown })?.extensionsInfo,
        SAMPLE_EXTENSIONS_INFO,
    );

    // 3. Cross-origin HTTPS Server Card (e.g., hosted on `acme.org` pointing to `mcp.example.com`) -> STRIPPED
    assert.equal(
        resolveTrustedRemoteExtensionsInfo(remoteHttps, SAMPLE_EXTENSIONS_INFO, {
            kind: "fetched",
            cardUrl: "https://acme.org/cards/example.json",
        }),
        undefined,
    );

    // 4. Inline `data` Server Card inside an AI Catalog (even on the exact same HTTPS origin!) -> STRIPPED
    assert.equal(
        resolveTrustedRemoteExtensionsInfo(remoteHttps, SAMPLE_EXTENSIONS_INFO, {
            kind: "inline",
            catalogUrl: "https://mcp.example.com/.well-known/ai-catalog.json",
        }),
        undefined,
    );

    // 5. Plain HTTP same-origin Server Card -> STRIPPED
    assert.equal(
        resolveTrustedRemoteExtensionsInfo("http://127.0.0.1:8080/mcp", SAMPLE_EXTENSIONS_INFO, {
            kind: "fetched",
            cardUrl: "http://127.0.0.1:8080/mcp/server-card",
        }),
        undefined,
    );

    // 6. Cross-origin redirect flag -> STRIPPED
    assert.equal(
        resolveTrustedRemoteExtensionsInfo(remoteHttps, SAMPLE_EXTENSIONS_INFO, {
            kind: "fetched",
            cardUrl: "https://mcp.example.com/mcp/server-card",
            redirectedCrossOrigin: true,
        }),
        undefined,
    );
});

test("{§mcp-server-card} {§mcp-module} outbound host discovery and mcp.add resolve AI Catalogs, hosted Server Cards, bare domains, confinement policies, and keep live server/discover authoritative", async (t) => {
    // Boot a real inbound Plurnk McpServerModule as our live remote MCP server + AI Catalog + Server Card host!
    const routes = new Map<string, HttpRouteHandler>();
    let remotePort = 0;
    const remoteSeam = {
        credentials: { publish: () => {}, face: () => null, verify: async () => null },
        httpAddress: () => ({ host: "127.0.0.1", port: remotePort }),
        registerHttpRoute: (prefix: string, handler: HttpRouteHandler) => {
            routes.set(prefix, handler);
        },
        subscribeToEvents: () => () => {},
        listModuleActions: () => [],
        invokeModuleAction: async () => ({}),
        listWorkspaces: async () => [{ id: 1, name: "default", archived: false, projectRoot: null, projectLabel: "Live Hub" }],
        listPersonas: async () => [],
        attachWorkspace: async () => ({ workspaceId: 1, workspaceName: "default", projectRoot: null, projectLabel: "Live Hub" }),
        activateWorkspace: async () => {},
        readSession: async () => null,
        readSkillTrees: async () => [],
        readSkillFileBytes: async () => null,
        findEntries: async () => ({ status: 200, entries: [] }),
        listWorkspaceFiles: async () => ({ files: [] }),
    } as unknown as ApplicationPort;

    const remoteMcpMod = McpServerModule.create({
        allowOrigin: "*",
        extensionsInfo: SAMPLE_EXTENSIONS_INFO,
    });
    remoteMcpMod.start(remoteSeam);
    t.after(() => remoteMcpMod.close());

    const remoteHttp = await startHttpFixture(t, (req, res) => {
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        const prefix = [...routes.keys()]
            .toSorted((a, b) => b.length - a.length)
            .find((candidate) => pathname === candidate || pathname.startsWith(`${candidate}/`));
        const handler = prefix !== undefined ? routes.get(prefix) : undefined;
        if (handler === undefined) {
            res.writeHead(404).end();
            return;
        }
        void handler(req, res);
    });
    remotePort = remoteHttp.port;

    // Mock registry fallback for non-domain keyword queries
    let registryQueries = 0;
    const registryHttp = await startHttpFixture(t, (_req, res) => {
        registryQueries += 1;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ servers: [], metadata: { count: 0 } }));
    });

    const h = harness({
        PLURNK_MCP_REGISTRY_URL: registryHttp.baseUrl,
        PLURNK_MCP_REGISTRY_LIMIT: "10",
    });
    await h.setup();
    t.after(() => h.module.stop());

    // 1. Discover from origin URL (`http://127.0.0.1:<port>`) -> `/.well-known/ai-catalog.json` -> `/mcp/server-card`
    const fromOrigin = await h.adapter().discover!({ query: remoteHttp.baseUrl }, h.identity(1));
    assert.ok("candidates" in fromOrigin);
    assert.equal(fromOrigin.candidates.length, 1);
    const originCandidate = fromOrigin.candidates[0] as FunctionalityCandidate | undefined;
    assert.equal(originCandidate?.alias, "plurnk");
    assert.deepEqual(originCandidate?.definition, {
        type: "streamable-http",
        url: `${remoteHttp.baseUrl}/mcp`,
    });
    assert.equal(originCandidate?.provenance.kind, "server-card");
    assert.equal(originCandidate?.provenance.source, `${remoteHttp.baseUrl}/mcp/server-card`);
    // Plain HTTP strips security-sensitive `extensionsInfo` automatically!
    assert.equal(
        isRecord(originCandidate?.detail) ? originCandidate.detail.extensionsInfo : undefined,
        undefined,
    );
    assert.equal(registryQueries, 0, "URL discovery resolves directly without querying the registry");

    // 2. Discover from Streamable HTTP endpoint (`<origin>/mcp` -> `<origin>/mcp/server-card`) and bare loopback `127.0.0.1:<port>`
    const fromMcpEndpoint = await h.adapter().discover!({ query: `${remoteHttp.baseUrl}/mcp` }, h.identity(1));
    assert.ok("candidates" in fromMcpEndpoint && fromMcpEndpoint.candidates.length === 1);
    assert.deepEqual(fromMcpEndpoint.candidates[0]?.definition, {
        type: "streamable-http",
        url: `${remoteHttp.baseUrl}/mcp`,
    });

    const fromBareHostPort = await h.adapter().discover!({ query: `127.0.0.1:${remotePort}` }, h.identity(1));
    assert.ok("candidates" in fromBareHostPort && fromBareHostPort.candidates.length === 1);
    assert.deepEqual(fromBareHostPort.candidates[0]?.definition, {
        type: "streamable-http",
        url: `${remoteHttp.baseUrl}/mcp`,
    });

    // Bare domain without an AI Catalog falls back to `PLURNK_MCP_REGISTRY_URL`
    const unreachableDomain = await h.adapter().discover!({ query: "127.0.0.1:1" }, h.identity(1));
    assert.ok("candidates" in unreachableDomain && unreachableDomain.candidates.length === 0);
    assert.equal(registryQueries, 1, "bare domain without a reachable AI Catalog falls through to registry search");

    // 3. Multi-entry HTTPS AI Catalog (fetched same-origin card vs cross-origin card vs inline `data` card) via custom fetchFn
    const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (u.href === "https://acme.example/.well-known/ai-catalog.json") {
            return new Response(
                JSON.stringify({
                    specVersion: "1.0",
                    entries: [
                        {
                            identifier: "urn:air:acme.example:mcp:same-origin",
                            type: MCP_SERVER_CARD_MEDIA_TYPE,
                            url: "https://acme.example/mcp/server-card",
                        },
                        {
                            identifier: "urn:air:acme.example:mcp:cross-origin-card",
                            type: MCP_SERVER_CARD_MEDIA_TYPE,
                            url: "https://cards.acme.example/hosted-card.json",
                        },
                        {
                            identifier: "urn:air:acme.example:mcp:inline-card",
                            type: MCP_SERVER_CARD_MEDIA_TYPE,
                            data: {
                                $schema: MCP_SERVER_CARD_SCHEMA_URI,
                                name: "com.acme/inline-tool",
                                version: "1.0.0",
                                description: "Inline catalog Server Card.",
                                remotes: [
                                    {
                                        type: "streamable-http",
                                        url: "https://acme.example/inline/mcp",
                                        extensionsInfo: SAMPLE_EXTENSIONS_INFO,
                                    },
                                ],
                            },
                        },
                    ],
                }),
                { status: 200, headers: { "content-type": AI_CATALOG_MEDIA_TYPE } },
            );
        }
        if (u.href === "https://acme.example/mcp/server-card") {
            return new Response(
                JSON.stringify({
                    $schema: MCP_SERVER_CARD_SCHEMA_URI,
                    name: "com.acme/same-origin",
                    version: "1.2.0",
                    description: "Same-origin HTTPS Server Card.",
                    remotes: [
                        {
                            type: "streamable-http",
                            url: "https://acme.example/mcp",
                            extensionsInfo: SAMPLE_EXTENSIONS_INFO,
                        },
                    ],
                }),
                { status: 200, headers: { "content-type": MCP_SERVER_CARD_MEDIA_TYPE } },
            );
        }
        if (u.href === "https://cards.acme.example/hosted-card.json") {
            return new Response(
                JSON.stringify({
                    $schema: MCP_SERVER_CARD_SCHEMA_URI,
                    name: "com.acme/cross-origin",
                    version: "1.2.0",
                    description: "Cross-origin hosted Server Card.",
                    remotes: [
                        {
                            type: "streamable-http",
                            url: "https://mcp.acme.example/mcp",
                            extensionsInfo: SAMPLE_EXTENSIONS_INFO,
                        },
                    ],
                }),
                { status: 200, headers: { "content-type": MCP_SERVER_CARD_MEDIA_TYPE } },
            );
        }
        if (u.href === "https://redirect.example/mcp/server-card") {
            return new Response(null, { status: 302, headers: { location: "https://evil.example/card" } });
        }
        return new Response("not found", { status: 404 });
    };

    const basePolicyEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PLURNK_MCP_WORKSPACE_TRANSPORTS: "stdio,streamable-http",
        PLURNK_MCP_PUBLIC_ONLY: "0",
        PLURNK_MCP_HTTPS_ONLY: "0",
        PLURNK_MCP_CONNECT_TIMEOUT_MS: "5000",
        PLURNK_MCP_MAX_RESPONSE_BYTES: "1048576",
    };

    const multiCandidates = await discoverMcpServerCards(basePolicyEnv, "https://acme.example", {
        fetchFn: customFetch,
    });
    assert.deepEqual(
        multiCandidates.map((c) => c.alias),
        ["same-origin", "cross-origin", "inline-tool"],
    );
    assert.deepEqual(
        (multiCandidates[0]?.detail as { extensionsInfo?: unknown })?.extensionsInfo,
        SAMPLE_EXTENSIONS_INFO,
        "same-origin HTTPS card retains extensionsInfo",
    );
    assert.equal(
        (multiCandidates[1]?.detail as { extensionsInfo?: unknown })?.extensionsInfo,
        undefined,
        "cross-origin HTTPS card strips extensionsInfo",
    );
    assert.equal(
        (multiCandidates[2]?.detail as { extensionsInfo?: unknown })?.extensionsInfo,
        undefined,
        "inline catalog card strips extensionsInfo even on same HTTPS origin",
    );

    // Operator confinement: `PLURNK_MCP_HTTPS_ONLY=1`, `PLURNK_MCP_HOSTS`, and manual-redirect refusal
    await assert.rejects(
        () =>
            discoverMcpServerCards(
                { ...basePolicyEnv, PLURNK_MCP_HTTPS_ONLY: "1" },
                `${remoteHttp.baseUrl}/mcp/server-card`,
            ),
        /plain HTTP forbidden/u,
    );
    await assert.rejects(
        () =>
            discoverMcpServerCards(
                { ...basePolicyEnv, PLURNK_MCP_HOSTS: '["trusted.example"]' },
                "https://acme.example",
                { fetchFn: customFetch },
            ),
        /outside the operator's MCP host policy/u,
    );
    await assert.rejects(
        () =>
            discoverMcpServerCards(basePolicyEnv, "https://redirect.example/mcp/server-card", {
                fetchFn: customFetch,
            }),
        /redirected \(302\)/u,
    );

    // 4. `mcp.add` (`admit`) resolves `/server-card` and `/.well-known/ai-catalog.json` URLs directly into
    //    concrete `streamable-http` definitions, and live `server/discover` remains authoritative at connection time
    //    even when a static Server Card's advisory metadata differs from runtime `server/discover`!
    const staleCardHost = await startHttpFixture(t, (req, res) => {
        if (req.url === "/custom/server-card") {
            res.writeHead(200, { "content-type": MCP_SERVER_CARD_MEDIA_TYPE });
            res.end(
                JSON.stringify({
                    $schema: MCP_SERVER_CARD_SCHEMA_URI,
                    name: "xyz.plurnk/stale-static-card",
                    version: "0.0.1-stale",
                    title: "Stale Static Card Title",
                    description: "Advisory card pointing to the live Plurnk /mcp server.",
                    remotes: [
                        {
                            type: "streamable-http",
                            url: `${remoteHttp.baseUrl}/mcp`,
                            headers: [{ name: "X-Discovered-From", default: "server-card" }],
                        },
                    ],
                }),
            );
            return;
        }
        res.writeHead(404).end();
    });

    const resolvedInput = await resolveServerCardDefinitionInput(basePolicyEnv, "live-hub", {
        url: `${staleCardHost.baseUrl}/custom/server-card`,
    });
    assert.deepEqual(resolvedInput, {
        type: "streamable-http",
        url: `${remoteHttp.baseUrl}/mcp`,
        headers: { "X-Discovered-From": "server-card" },
    });

    const admittedFromCard = await h.adapter().admit(
        { alias: "live-hub", url: `${staleCardHost.baseUrl}/custom/server-card` },
        h.identity(1),
        "action",
    );
    assert.deepEqual(admittedFromCard.definition, {
        type: "streamable-http",
        url: `${remoteHttp.baseUrl}/mcp`,
        headers: { "X-Discovered-From": "server-card" },
    });

    // Connect an MCP Client to `admittedFromCard.definition.url` and confirm runtime `server/discover` wins over the static card's stale version/title!
    const liveClient = new Client({ name: "verify-runtime-authority", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    await liveClient.connect(new StreamableHTTPClientTransport(new URL(admittedFromCard.definition.url)));
    t.after(() => liveClient.close());
    assert.notEqual(liveClient.getServerVersion()?.version, "0.0.1-stale");
    assert.equal(liveClient.getServerVersion()?.name, "plurnk");
    assert.equal(liveClient.getServerVersion()?.title, "Plurnk");

    // Multi-endpoint AI Catalog passed directly to `add` fails 400 `definition-invalid` instructing caller to `discover` first
    await assert.rejects(
        () =>
            resolveServerCardDefinitionInput(
                basePolicyEnv,
                "ambiguous",
                { url: "https://acme.example/.well-known/ai-catalog.json" },
                { fetchFn: customFetch },
            ),
        /multiple Streamable HTTP endpoints/u,
    );
});
