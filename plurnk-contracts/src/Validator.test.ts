import test, { describe } from "node:test";
import assert from "node:assert/strict";
import Validator, { InvalidOperationResultError, InvalidProblemDetailsError } from "./Validator.ts";
import Problems from "./Problems.ts";
import PlurnkParseError from "./PlurnkParseError.ts";
import { PROPOSAL_POLICIES, UNKNOWN_POSITION, SESSION_NAME, SKILL_NAME } from "./types.ts";
import { type ClientDisplayCapabilities, type McpOAuth, type McpServerDefinition, type ModelCatalogPage, type RangeExtent } from "./types.generated.ts";
import { errnoCode, isRecord, isSafeInteger } from "./guards.ts";

describe("Validator", () => {
test("{§configuration-repair-path} lifecycle and discovery share source identifiers independently of ownership and readiness", () => {
    const provenance = { kind: "environment", source: "PLURNK_MCP_code_search" };
    for (const origin of ["host", "service", "workspace", "session"] as const) {
        assert.deepEqual(Validator.assertFunctionalityListQuery({ origin }), { origin });
    }
    for (const state of ["active", "dormant", "disabled", "unavailable", "authorization-required"]) {
        const definition = {
            alias: "code-search", origin: "host", state, provenance,
            ...(state === "unavailable" ? { problem: Problems.create("fixture", "offline", 503, "Unavailable.") } : {}),
            ...(state === "authorization-required" ? { authorization: { url: "https://example.test/login" } } : {}),
        };
        const result = { family: "mcp", definitions: [definition], offset: 0, total: 1 };
        assert.deepEqual(Validator.assertFunctionalityListResult(result), result);
        for (const invalid of [{ kind: "environment" }, { source: "" }, { ...provenance, value: "secret-value" }]) {
            assert.throws(() => Validator.assertFunctionalityListResult({ ...result, definitions: [{ ...definition, provenance: invalid }] }), TypeError);
        }
    }
    const discovery = { family: "mcp", candidates: [{ definition: {}, provenance, detail: { matched: 1 } }], total: 1, nextCursor: "offset:1" };
    assert.deepEqual(Validator.assertFunctionalityDiscoverResult(discovery), discovery);
    assert.deepEqual(Validator.assertFunctionalityListQuery({ query: "git", state: "active", origin: "workspace", offset: 10, limit: 10 }), {
        query: "git", state: "active", origin: "workspace", offset: 10, limit: 10,
    });
    assert.deepEqual(Validator.assertFunctionalityListQuery({ state: "disabled", posture: "opt-in" }), {
        state: "disabled", posture: "opt-in",
    });
    assert.throws(() => Validator.assertFunctionalityListQuery({ posture: "active" }), TypeError);
    const optInResult = {
        family: "skills",
        definitions: [{ alias: "plurnk-book", origin: "host", state: "disabled", posture: "opt-in", provenance }],
        offset: 0,
        total: 1,
    };
    assert.deepEqual(Validator.assertFunctionalityListResult(optInResult), optInResult);
    assert.throws(
        () => Validator.assertFunctionalityListResult({
            ...optInResult,
            definitions: [{ alias: "plurnk-book", origin: "host", state: "disabled", posture: "disabled" }],
        }),
        TypeError,
    );
    assert.throws(() => Validator.assertFunctionalityListQuery({ limit: 101 }), TypeError);
    assert.throws(() => Validator.assertFunctionalityListResult({ family: "mcp", definitions: [], offset: 0, total: 3 }), TypeError);
    assert.throws(() => Validator.assertFunctionalityListResult({ family: "mcp", definitions: [], offset: 0, total: 0, nextOffset: 1 }), TypeError);
    assert.deepEqual(
        Validator.assertFunctionalityListResult({ family: "mcp", definitions: [], offset: 5, total: 3 }),
        { family: "mcp", definitions: [], offset: 5, total: 3 },
    );

    const configQuery = { query: "MODEL", origin: "session" as const, editableOnly: true };
    assert.deepEqual(Validator.assertConfigListQuery(configQuery), configQuery);
    assert.throws(() => Validator.assertConfigListQuery({ origin: "turn" }), TypeError);
    assert.throws(() => Validator.assertConfigListQuery({ extra: 1 }), TypeError);
    const configEntry = {
        key: "PLURNK_MODEL",
        value: "fast",
        origin: "session" as const,
        source: "session",
        secret: false,
        editable: true,
        owner: "@plurnk/plurnk-aliases",
        shadows: { origin: "workspace" as const, source: "workspace", value: "slow" },
    };
    const configList = { scope: "session" as const, entries: [configEntry], allowlist: ["PLURNK_MODEL"] };
    assert.deepEqual(Validator.assertConfigListResult(configList), configList);
    assert.throws(() => Validator.assertConfigListResult({ ...configList, scope: "turn" }), TypeError);
    const configMutation = { scope: "session" as const, key: "PLURNK_MODEL", entry: configEntry, removed: false };
    assert.deepEqual(Validator.assertConfigMutationResult(configMutation), configMutation);
    assert.throws(() => Validator.assertConfigMutationResult({ ...configMutation, removed: "no" }), TypeError);
});

test("{§agent-skills-directory}: wire definitions admit Unicode and digit-leading names with exact identity", () => {
    for (const name of ["3d-models", "café", "分析", "𐐨-demo", "ⅳ", "ｓｋｉｌｌ", "𐐨".repeat(64)]) {
        assert.equal(SKILL_NAME.test(name), true, name);
    }
    for (const name of ["", "CAFÉ", "ǅemo", "Ⅳ", "caf--é", "-café", "café-", "caf_e", "cafe\u0301", "hello world", "𐐨".repeat(65)]) {
        assert.equal(SKILL_NAME.test(name), false, name);
    }
    for (const definition of [{}, { source: "example/skills" }, { source: "example/skills", ref: "main", commit: "a".repeat(40) }]) {
        assert.deepEqual(Validator.assertSkillDefinition(definition), definition);
    }
    assert.throws(() => Validator.assertSkillDefinition({ name: "review", source: "/srv/review" }), TypeError,
        "skill definitions do not repeat the map alias");
    assert.throws(() => Validator.assertSkillDefinition({ source: "/srv/review", scope: "project" }), TypeError,
        "source locations do not introduce installation scopes");
});

test("{§oauth-continuation}: an authentication challenge needs no URL until the client starts authorization", () => {
    for (const authorization of [{}, { url: "https://example.test/login" }]) {
        const result = { family: "mcp", definitions: [{ alias: "remote", origin: "workspace", state: "authorization-required", authorization }], offset: 0, total: 1 };
        assert.deepEqual(Validator.assertFunctionalityListResult(result), result);
    }
    for (const authorization of [undefined, { url: null }, { redirectUrl: "http://127.0.0.1:9876/callback" }]) {
        assert.throws(() => Validator.assertFunctionalityListResult({ family: "mcp", offset: 0, total: 1, definitions: [{
            alias: "remote", origin: "workspace", state: "authorization-required", ...(authorization === undefined ? {} : { authorization }),
        }] }), TypeError);
    }
});

test("{§oauth-continuation}: callback acceptance is not a published capability snapshot", () => {
    const schema = { $ref: "https://schemas.plurnk.xyz/v0/McpOAuthCompletionResult.json" };
    assert.equal(Validator.validateJsonSchemaInstance(schema, { status: 202, alias: "remote" }).valid, true);
    for (const invalid of [
        { status: 200, alias: "remote" }, { status: 202 }, { status: 202, alias: "" },
        { status: 202, alias: "remote", definition: { state: "active" } },
    ]) assert.equal(Validator.validateJsonSchemaInstance(schema, invalid).valid, false, JSON.stringify(invalid));
});

test("{§oauth-continuation}: beginning sign-in distinguishes consent, pending publication, and active tools", () => {
    const schema = { $ref: "https://schemas.plurnk.xyz/v0/McpOAuthBeginResult.json" };
    const authorization = { url: "https://identity.example/authorize?state=fixture" };
    for (const valid of [
        { status: 200, alias: "remote" }, { status: 202, alias: "remote" },
        { status: 202, alias: "remote", authorization },
    ]) assert.equal(Validator.validateJsonSchemaInstance(schema, valid).valid, true, JSON.stringify(valid));
    for (const invalid of [
        { status: 200, alias: "remote", authorization }, { status: 202, alias: "" },
        { status: 202, alias: "remote", authorization: {} },
        { status: 202, alias: "remote", definition: { state: "active" } },
    ]) assert.equal(Validator.validateJsonSchemaInstance(schema, invalid).valid, false, JSON.stringify(invalid));
});

test("{§proposal-and-model-contracts}: model routes and bounded catalog pages preserve readiness evidence", () => {
    const directRoute: unknown = { provider: "google", model: "gemini-3-flash" };
    assert.deepEqual(
        Validator.assertModelRoute(directRoute),
        { provider: "google", model: "gemini-3-flash" },
    );
    assert.deepEqual(
        Validator.assertModelRoute({ alias: "gemini", provider: "google", model: "gemini-3-flash" }),
        { alias: "gemini", provider: "google", model: "gemini-3-flash" },
    );
    assert.throws(
        () => Validator.assertModelRoute({ alias: "", provider: "google", model: "gemini" }),
        TypeError,
    );
    assert.throws(
        () => Validator.assertModelRoute({
            alias: "private",
            provider: "openai",
            model: "local",
            baseUrl: "http://private-host.internal/v1",
        }),
        TypeError,
        "daemon-owned endpoint configuration never crosses the client wire",
    );

    assert.deepEqual(
        Validator.assertModelCatalogQuery({
            search: "gemini",
            availability: "all",
            minInputPer1M: 0.5,
            maxInputPer1M: 15,
            sort: "cost-desc",
            offset: 10,
            limit: 20,
        }),
        {
            search: "gemini",
            availability: "all",
            minInputPer1M: 0.5,
            maxInputPer1M: 15,
            sort: "cost-desc",
            offset: 10,
            limit: 20,
        },
    );
    for (const invalidQuery of [
        { limit: 101 },
        { minInputPer1M: -0.1 },
        { maxInputPer1M: -1 },
        { sort: "price" },
    ]) {
        assert.throws(
            () => Validator.assertModelCatalogQuery(invalidQuery),
            TypeError,
            JSON.stringify(invalidQuery),
        );
    }

    const unavailable = {
        ready: false,
        causes: [{
            kind: "credential" as const,
            alternatives: [["GOOGLE_API_KEY"], ["GEMINI_API_KEY"]] as [[string], [string]],
        }],
    };
    const untrustedReadiness: unknown = unavailable;
    assert.equal(Validator.assertModelReadiness(untrustedReadiness), unavailable);
    assert.deepEqual(
        Validator.assertModelReadiness({
            ready: false,
            causes: [{ kind: "credential", alternatives: [["302AI_API_KEY"]] }],
        }),
        { ready: false, causes: [{ kind: "credential", alternatives: [["302AI_API_KEY"]] }] },
        "Models.dev environment names are OS keys, not shell identifiers",
    );
    assert.throws(
        () => Validator.assertModelReadiness({ ready: true, causes: unavailable.causes }),
        TypeError,
    );
    assert.throws(
        () => Validator.assertModelReadiness({ ready: false, causes: [] }),
        TypeError,
    );

    const page: ModelCatalogPage = {
        items: [{
            selector: "google/gemini-3-flash",
            provider: "google",
            providerName: "Google",
            model: "gemini-3-flash",
            modelName: "Gemini 3 Flash",
            limits: { contextTokens: 1_000_000, outputTokens: 65_536 },
            capabilities: {
                attachment: true,
                reasoning: true,
                efforts: ["adaptive", "low", "medium", "high"],
                toolCall: true,
                structuredOutput: true,
                temperature: true,
                inputModalities: ["text", "image"],
                outputModalities: ["text"],
            },
            cost: {
                inputPer1M: 0.3,
                outputPer1M: 2.5,
                cacheReadPer1M: 0.03,
            },
            readiness: unavailable,
        }],
        offset: 0,
        total: 1,
    };
    const untrustedPage: unknown = page;
    assert.equal(Validator.assertModelCatalogPage(untrustedPage), page, "the wire validator narrows unknown input");
    for (const badCost of [{ inputPer1M: -1, outputPer1M: 1 }, { inputPer1M: 1 }, { inputPer1M: 1, outputPer1M: 2, extra: 3 }]) {
        assert.throws(
            () => Validator.assertModelCatalogPage({
                ...page,
                items: [{ ...page.items[0], cost: badCost }],
            }),
            TypeError,
            JSON.stringify(badCost),
        );
    }
    const { efforts: _policies, ...withoutPolicies } = page.items[0].capabilities;
    assert.throws(
        () => Validator.assertModelCatalogPage({ ...page, items: [{ ...page.items[0], capabilities: withoutPolicies }] }),
        TypeError,
    );
    for (const efforts of [[], ["adaptive", "adaptive"], ["minimal"], ["on"]]) {
        assert.throws(
            () => Validator.assertModelCatalogPage({
                ...page,
                items: [{ ...page.items[0], capabilities: { ...page.items[0].capabilities, efforts } }],
            }),
            TypeError,
            "catalog choices are present, unique, and members of the portable policy vocabulary",
        );
    }
    assert.throws(
        () => Validator.assertModelCatalogPage({ ...page, nextOffset: 0 }),
        TypeError,
    );
    assert.throws(
        () => Validator.assertModelCatalogPage({
            ...page,
            items: [{ ...page.items[0], selector: "google/a-different-model" }],
        }),
        TypeError,
    );
});

test("{§proposal-and-model-contracts}: effort is the exact shared portable vocabulary", () => {
    for (const policy of ["off", "adaptive", "low", "medium", "high", "xhigh", "max"] as const) {
        assert.equal(Validator.assertEffort(policy), policy);
    }
    for (const invalid of ["on", "minimal", "ultra", "", null]) {
        assert.throws(() => Validator.assertEffort(invalid), TypeError);
    }
});

test("{§provider-request-accounting} client interactions carry one generic tool contract without owner-private continuation state", () => {
    const formRequest = {
        toolName: "question",
        mode: "form" as const,
        message: "The operation needs more information.",
        requestedSchema: {
            type: "object",
            required: ["repository"],
            properties: { repository: { type: "string" } },
        },
    };
    const urlRequest = {
        toolName: "mcp_input_required",
        mode: "url" as const,
        message: "Authorize the service in a browser.",
        elicitationId: "auth-1",
        url: "https://example.test/authorize",
    };
    const projection = {
        interactionId: 1,
        recipient: "test://primary",
        sessionId: 2,
        loopId: 3,
        turnId: 4,
        request: formRequest,
    };
    const resolution = { action: "accept" as const, content: { repository: "one" } };

    assert.equal(Validator.assertClientInteractionRequest(formRequest), formRequest);
    assert.equal(Validator.assertClientInteractionRequest(urlRequest), urlRequest);
    assert.equal(Validator.assertClientInteractionProjection(projection), projection);
    assert.equal(Validator.assertClientInteractionResolution(resolution), resolution);
    assert.equal(
        Validator.assertClientInteractionResolution({ action: "decline" as const }).action,
        "decline",
    );
    assert.equal(
        Validator.assertClientInteractionResolution({ action: "cancel" as const }).action,
        "cancel",
    );

    assert.throws(
        () => Validator.assertClientInteractionRequest({ ...formRequest, requestState: "private" }),
        TypeError,
    );
    assert.throws(
        () => Validator.assertClientInteractionProjection({ ...projection, workspaceId: 9 }),
        TypeError,
    );
    assert.throws(
        () => Validator.assertClientInteractionResolution({ action: "cancel", content: {} }),
        TypeError,
    );
    assert.throws(
        () => Validator.assertClientInteractionResolution({ action: "decline", content: {} }),
        TypeError,
    );
});

test("{§mcp-server-definition}: MCP definitions contain transport and authorization, not installation or runtime state", () => {
    const definitions: McpServerDefinition[] = [
        { type: "stdio", command: "./bin/validator", args: ["--config", "${CONFIG}"], env: { TOKEN: "${VALIDATOR_TOKEN}" }, cwd: "/srv/validator" },
        { type: "stdio", command: "npx", args: ["-y", "example-server@1.0.0"], plurnkWorkspace: "ops", plurnkSession: "inbox" },
        { type: "streamable-http", url: "https://deploy.example.com/mcp", headers: { "X-Tenant": "${TENANT}" }, plurnkWorkspace: ["ops", "prod"], plurnkSession: "${PLURNK_SESSION}" },
        { type: "streamable-http", url: "https://example.com/mcp", authorization: { type: "bearer", token: "${TOKEN}" }, plurnkWorkspace: "*" },
        { type: "streamable-http", url: "https://example.com/mcp", authorization: { type: "oauth", redirectUrl: "http://localhost/callback" } },
        { type: "streamable-http", url: "https://example.com/mcp", authorization: { type: "client-credentials", clientId: "session", clientSecret: "${SECRET}" } },
    ];
    for (const definition of definitions) assert.equal(Validator.assertMcpServerDefinition(definition), definition);
    for (const invalid of [
        { type: "sse", url: "https://legacy.example.com/sse" },
        { command: "npx" },
        { name: "extra", type: "stdio", command: "npx" },
        { type: "stdio", command: "npx", undeclared: true },
        { type: "stdio", command: "npx", url: "https://example.com/mcp" },
        { type: "stdio", command: "npx", authorization: { type: "bearer", token: "${T}" } },
        { type: "streamable-http", url: "https://example.com/mcp", authorization: { type: "bearer", token: "literal-secret" } },
        { type: "streamable-http", url: "ftp://example.com/mcp" },
        { type: "stdio", command: "npx", plurnkWorkspace: "" },
        { type: "stdio", command: "npx", plurnkWorkspace: [] },
        { type: "stdio", command: "npx", plurnkWorkspace: ["ops", ""] },
        { type: "streamable-http", url: "https://example.com/mcp", plurnkSession: "" },
    ]) {
        assert.throws(() => Validator.assertMcpServerDefinition(invalid), TypeError, JSON.stringify(invalid));
    }
});

test("{§mcp-server-definition}: MCP OAuth takes exactly one identity mode, and every secret is a symbolic reference", () => {
    const settings: McpOAuth[] = [
        { type: "oauth" },
        { type: "oauth", scope: "read" },
        { type: "oauth", clientMetadataUrl: "https://plurnk.example/oauth/client.json" },
        { type: "oauth", clientId: "plurnk", clientSecret: "${GITEA_SECRET}" },
        { type: "oauth", redirectUrl: "http://127.0.0.1:8765/callback", clientMetadataUrl: "https://plurnk.example/oauth/client.json" },
        { type: "oauth", redirectUrl: "http://127.0.0.1:8765/callback", clientId: "plurnk", clientSecret: "${GITEA_SECRET}", scope: "read" },
        { type: "oauth", redirectUrl: "http://127.0.0.1:8765/callback" },
        { type: "client-credentials", clientId: "session", clientSecret: "${SESSION_SECRET}", issuer: "https://auth.example.com" },
    ];
    for (const setting of settings) assert.equal(Validator.assertMcpOAuth(setting), setting);
    for (const invalid of [
        { type: "oauth", redirectUrl: 8765 },
        { type: "oauth", redirectUrl: "http://127.0.0.1:8765/callback", clientMetadataUrl: "https://plurnk.example/oauth/client.json", clientId: "plurnk", clientSecret: "${S}" },
        { type: "client-credentials", clientId: "session", clientSecret: "literal-secret" },
        { type: "bearer", token: "${TOKEN}" },
    ]) {
        assert.throws(() => Validator.assertMcpOAuth(invalid), TypeError, JSON.stringify(invalid));
    }
});

test("{§mcp-server-definition}: an interactive sign-in may bind its issuer and add authorization parameters, never the flow's own", () => {
    const additions = { issuer: "https://accounts.example.com", authorizationParams: { access_type: "offline", prompt: "consent" } };
    for (const mode of [{}, { clientMetadataUrl: "https://plurnk.example/oauth/client.json" }, { clientId: "plurnk", clientSecret: "${GITEA_SECRET}" }]) {
        const setting = { type: "oauth" as const, ...mode, ...additions };
        assert.equal(Validator.assertMcpOAuth(setting), setting, JSON.stringify(setting));
    }
    const reserved = ["response_type", "client_id", "redirect_uri", "scope", "state", "code_challenge", "code_challenge_method", "resource"];
    for (const invalid of [
        ...reserved.map((name) => ({ type: "oauth", authorizationParams: { [name]: "x" } })),
        { type: "oauth", authorizationParams: {} },
        { type: "oauth", authorizationParams: { access_type: 1 } },
        { type: "oauth", issuer: "accounts.example.com" },
        { type: "client-credentials", clientId: "session", clientSecret: "${SESSION_SECRET}", authorizationParams: { access_type: "offline" } },
    ]) {
        assert.throws(() => Validator.assertMcpOAuth(invalid), TypeError, JSON.stringify(invalid));
    }
});

test("{§mcp-server-definition} ClientDisplayCapabilities admits only discriminated client display metadata", () => {
    const capabilities: ClientDisplayCapabilities = [
        { kind: "scheme", scheme: "http", display: { glyph: "🌐" } },
        { kind: "scheme", scheme: "session", display: {} },
        { kind: "mimetype", mimetype: "text/markdown", display: { glyph: "󰽛" } },
    ];
    assert.equal(Validator.assertClientDisplayCapabilities(capabilities), capabilities);
    for (const invalid of [
        [{ kind: "scheme", mimetype: "text/plain", display: {} }],
        [{ kind: "mimetype", mimetype: "text/plain", display: { glyph: "" } }],
        [{ kind: "scheme", scheme: "file", display: { color: "blue" } }],
        [{ kind: "executor", name: "sh", display: { glyph: "🐚" } }],
    ]) {
        assert.throws(
            () => Validator.assertClientDisplayCapabilities(invalid),
            TypeError,
        );
    }
});

test("{§text-region} TextRegion requires complete ordered Unicode text coordinates", () => {
    const region = {
        startLine: 2,
        startColumn: 3,
        endLine: 4,
        endColumn: 1,
    };
    assert.equal(Validator.assertTextRegion(region), region);
    for (const invalid of [
        { startLine: 1, startColumn: 1, endLine: 1 },
        { startLine: 0, startColumn: 1, endLine: 1, endColumn: 1 },
        { startLine: Number.MAX_SAFE_INTEGER + 1, startColumn: 1, endLine: Number.MAX_SAFE_INTEGER + 1, endColumn: 1 },
        { startLine: 2, startColumn: 1, endLine: 1, endColumn: 1 },
        { startLine: 1, startColumn: 3, endLine: 1, endColumn: 2 },
    ]) {
        assert.throws(
            () => Validator.assertTextRegion(invalid),
            TypeError,
        );
    }
});

test("{§text-region}: RangeExtent has one compact, bounded selection shape", () => {
    const extent: RangeExtent = {
        unit: "resource",
        total: 20,
        requested: [1, 16],
        returned: [1, 16],
    };
    assert.equal(Validator.assertRangeExtent(extent), extent);
    assert.deepEqual(
        Validator.assertRangeExtent({ unit: "line", total: 20, requested: [0.5, 0.5] }),
        { unit: "line", total: 20, requested: [0.5, 0.5] },
        "a failed selection preserves the invalid numeric request as evidence",
    );
    for (const invalid of [
        { ...extent, unit: "item" },
        { ...extent, complete: false },
        { ...extent, requested: [1] },
        { ...extent, total: 0, returned: [1, 1] },
        { ...extent, returned: [17, 16] },
        { ...extent, returned: [1, 21] },
    ]) {
        assert.throws(
            () => Validator.assertRangeExtent(invalid),
            TypeError,
        );
    }
});

test("{§diagnostic-observation} Notice accepts open producer observations and typed positions", () => {
    for (const notice of [
        {
            source: "provider:local",
            kind: "output_unaccounted",
            level: "warn",
            message: "transported grammar diverged from the returned content",
            position: { type: "content-offset", line: 3, column: 12 },
        },
        {
            source: "engine:derivation",
            kind: "search_progress",
            level: "info",
            completed: 2,
            total: 3,
            percent: 66,
        },
        {
            source: "exec:search",
            kind: "search_progress",
            level: "info",
            position: { type: "log-coordinate", coordinate: "log:///1/2/3", op: "sh" },
        },
        {
            source: "engine:turn",
            kind: "turn_awaiting_model",
            level: "info",
        },
        {
            source: "engine:emission",
            kind: "emission_prose",
            level: "warn",
            directive: "Emit operations as `mcp` tool calls.",
            message: "Discarded prose outside `mcp` tool calls.",
        },
    ] as const) {
        assert.equal(Validator.assertNotice(notice), notice);
    }
});

test("{§diagnostic-observation} Notice rejects missing and malformed contract fields", () => {
    for (const notice of [
        { kind: "parse_error", level: "error" },
        { source: "grammar", level: "error" },
        { source: "grammar", kind: "parse_error" },
        { source: "grammar", kind: "parse_error", level: "debug" },
        { source: "Grammar:Bad", kind: "x", level: "error" },
        { source: "grammar", kind: "parse_error", level: "error", directive: "" },
        { source: "grammar", kind: "parse_error", level: "error", directive: "   " },
        {
            source: "grammar",
            kind: "parse_error",
            level: "error",
            position: { type: "byte-offset", offset: 42 },
        },
        {
            source: "grammar",
            kind: "parse_error",
            level: "error",
            position: { type: "content-offset", line: 0, column: 0 },
        },
    ]) {
        assert.throws(() => Validator.assertNotice(notice), TypeError);
    }
});

test("{§diagnostic-observation} ProblemDetails accepts an RFC 9457 occurrence with factual extensions", () => {
    const problem = {
        type: "https://problems.plurnk.xyz/scheme/file/result-range-unavailable",
        title: "Result range unavailable",
        status: 416,
        detail: "Matcher `heading` selected 0 rows, so result range `<30,100>` is invalid.",
        instance: "log:///1/2/3/read",
        stage: "matcher",
        matched: 0,
        requested: [30, 100],
        recovery: "Correct or remove the matcher.",
        retryable: false,
    };
    assert.equal(Validator.assertProblemDetails(problem), problem);
});

test("{§diagnostic-observation} Problems creates canonical typed occurrences", () => {
    assert.deepEqual(
        Problems.create("scheme:file", "not-found", 404, "Missing.", { pathname: "missing.txt" }),
        {
            type: "https://problems.plurnk.xyz/scheme/file/not-found",
            title: "Not found",
            status: 404,
            detail: "Missing.",
            pathname: "missing.txt",
        },
    );
    assert.equal(
        Problems.create("scheme:docs_peer", "entry-not-found", 404, "Missing.").type,
        "https://problems.plurnk.xyz/scheme/docs_peer/entry-not-found",
    );
    assert.throws(
        () => Problems.create("Scheme/File", "not-found", 404, "Missing."),
        /problem owner must be/,
    );
    assert.equal(
        Problems.create(
            "provider:example",
            "capacity-exceeded",
            413,
            "The provider cannot admit this request within its input capacity.",
            {},
            { title: "Provider input capacity exceeded" },
        ).title,
        "Provider input capacity exceeded",
    );
});

test("{§diagnostic-observation} Problems recognizes validated failures without depending on producer exception classes", () => {
    const problem = Problems.create("fixture", "unavailable", 502, "The fixture is unavailable.", { retryable: false });
    const result = { status: 502, problem };
    for (const error of [
        Object.assign(new Error(problem.detail), { problem }),
        Object.assign(new Error(problem.detail), { result }),
        Object.assign(new Error(problem.detail), { code: -32000, data: { ...problem, problem } }),
        Object.assign(new Error(problem.detail), { code: -32000, data: { plurnk: { problem } } }),
        Object.assign(new Error(problem.detail), { code: -32000, data: problem }),
        new Error(problem.detail, { cause: problem }),
        problem,
    ]) {
        assert.deepEqual(Problems.fromError(error), problem);
    }
    for (const error of [
        null, "failure", new Error("unexpected"),
        { problem: { status: 502 } },
        { result: { status: 502 } },
        { result: { status: 200, problem } },
        { result: { status: 500, problem }, problem },
        { code: -32603, data: { detail: "internal error without problem fields" } },
        { code: -32000, data: { problem: { status: 502 } } },
        { code: -32000, data: "non-object" },
    ]) {
        assert.equal(Problems.fromError(error), null, "malformed carriers remain unrecognized failures");
    }
    const unexpected = new Error("carrier accessor failed");
    assert.throws(() => Problems.fromError({ get problem() { throw unexpected; } }), (error) => error === unexpected);
});

test("{§diagnostic-observation} Problems projects one exact Problem without row-owned or duplicate facts", () => {
    const problem = Problems.create(
        "scheme:file",
        "range-not-satisfiable",
        416,
        "The requested line range exceeds the available extent.",
        {
            instance: "log:///1/2/3/read",
            stage: "projection",
            recovery: "Choose a range within the available extent.",
            retryable: false,
            target: "report.md <99,99>",
            source: "scheme:file",
            range: { unit: "line", total: 8, requested: [99, 99] },
        },
    );

    assert.deepEqual(
        Problems.project(problem, {
            status: 416,
            row: {
                target: "report.md <99,99>",
                source: "grammar",
            },
        }),
        {
            type: "https://problems.plurnk.xyz/scheme/file/range-not-satisfiable",
            detail: "The requested line range exceeds the available extent.",
            stage: "projection",
            recovery: "Choose a range within the available extent.",
            retryable: false,
            source: "scheme:file",
            range: { unit: "line", total: 8, requested: [99, 99] },
        },
    );
    assert.throws(
        () => Validator.assertProblemProjection({
            type: problem.type,
            detail: problem.detail,
            title: problem.title,
        }),
        TypeError,
    );
});

test("{§diagnostic-observation} Problems rejects a status contradiction and leaves exact instance identity outside the projection", () => {
    const problem = Problems.create("scheme:file", "not-found", 404, "The resource does not exist.", {
        instance: "log:///1/2/3/read",
    });

    assert.throws(
        () => Problems.project(problem, { status: 500 }),
        /status 404 does not match enclosing status 500/,
    );
    assert.deepEqual(Problems.project(problem, { status: 404 }), {
        type: "https://problems.plurnk.xyz/scheme/file/not-found",
        detail: "The resource does not exist.",
    });
});

test("{§diagnostic-observation} ProblemDetails rejects missing fields and non-absolute type URIs", () => {
    for (const invalid of [
        { status: 404 },
        {
            type: "not-an-absolute-uri",
            title: "Not found",
            status: 404,
            detail: "Missing.",
        },
        {
            type: "https://problems.plurnk.xyz/scheme/file/not-found",
            title: "Not found",
            status: 404,
            detail: "Missing.",
            recovery: "",
        },
    ]) {
        assert.throws(() => Validator.assertProblemDetails(invalid), InvalidProblemDetailsError);
    }
});

test("{§diagnostic-observation} OperationResult discriminates successes and RFC 9457 failures", () => {
    const success = { status: 200, content: "ok" };
    const failure = {
        status: 404,
        problem: {
            type: "https://problems.plurnk.xyz/scheme/file/not-found",
            title: "Not found",
            status: 404,
            detail: "Missing.",
        },
    };
    assert.equal(Validator.assertOperationResult(success), success);
    assert.equal(Validator.assertOperationResult(failure), failure);
    for (const invalid of [
        { status: 404 },
        {
            status: 200,
            problem: {
                type: "https://problems.plurnk.xyz/internal/contradiction",
                title: "Contradiction",
                status: 500,
                detail: "A success cannot carry a problem.",
            },
        },
        { status: 200, range: { unit: "line", total: 2, requested: [1, 16], complete: true } },
    ]) {
        assert.throws(() => Validator.assertOperationResult(invalid), InvalidOperationResultError);
    }
});

test("{§diagnostic-observation} OperationResult rejects mismatched envelope and Problem statuses", () => {
    const mismatch = {
        status: 404,
        problem: {
            type: "https://problems.plurnk.xyz/scheme/file/not-found",
            title: "Not found",
            status: 409,
            detail: "Missing.",
        },
    };
    assert.throws(() => Validator.assertOperationResult(mismatch), InvalidOperationResultError);

    const malformedRange = {
        status: 200,
        range: { unit: "line", total: 2, requested: [1, 16], returned: [1, 3] },
    };
    assert.throws(
        () => Validator.assertOperationResult(malformedRange),
        (error: unknown) => error instanceof InvalidOperationResultError
            && error.cause instanceof TypeError,
    );
});

test("{§session-ownership}: owner declarations require an address, explicit supported tools and attendance", () => {
    for (const [tools, interactive] of [[[], false], [["request_approval"], false], [["request_approval", "question", "mcp_input_required"], true]] as const) {
        const owner = { address: "acp://operator", tools: [...tools], interactive };
        assert.equal(Validator.assertSessionOwner(owner), owner);
    }
    for (const invalid of [{}, { address: "" , tools: [], interactive: false }, { address: "owner", interactive: false }, { address: "owner", tools: [] }, { address: "owner", tools: [], interactive: "yes" }, { address: "owner", tools: ["question", "question"], interactive: true }, { address: "owner", tools: [42], interactive: true }, { address: "owner", tools: [], interactive: false, undeclared: true }, null, []]) {
        assert.throws(() => Validator.assertSessionOwner(invalid), TypeError);
    }
    assert.deepEqual(PROPOSAL_POLICIES, ["review", "accept", "reject"]);
});

test("{§proposal-and-model-contracts} ProposalProjection validates one complete disposition-bearing client view", () => {
    const proposal = {
        logEntryId: 1,
        sessionId: 2,
        loopId: 3,
        turnId: 4,
        session: "primary",
        coordinate: "1/4/2",
        op: "send" as const,
        target: { scheme: null, authority: null, pathname: null },
        body: "",
        attrs: { question: "Which environment?" },
        owner: "test://primary",
        disposition: { decision: "review" as const },
    };
    assert.equal(Validator.assertProposalProjection(proposal), proposal);
    const timed = { ...proposal, expiresAt: "2026-10-16T12:00:00.000Z" };
    assert.equal(Validator.assertProposalProjection(timed), timed, "a gate that times out names its deadline");
    const withCommandSubject = {
        ...proposal,
        op: "sh" as const,
        subject: { type: "command" as const, command: "npm test", cwd: "/workspace" },
    };
    assert.equal(Validator.assertProposalProjection(withCommandSubject), withCommandSubject);
    const withToolSubject = {
        ...proposal,
        op: "edit" as const,
        subject: {
            type: "tool_call" as const,
            kind: "edit" as const,
            title: "edit (README.md)",
            locations: [{ path: "README.md" }],
            diff: { path: "README.md", patch: "--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new" },
        },
    };
    assert.equal(Validator.assertProposalProjection(withToolSubject), withToolSubject);

    for (const invalid of [
        { ...proposal, coordinate: "1/4" },
        { ...proposal, session: "" },
        { ...proposal, disposition: { owner: "loop" } },
        { ...proposal, owner: "" },
        { ...proposal, target: { scheme: null, pathname: null } },
        { ...proposal, workspaceId: 9 },
    ]) {
        assert.throws(() => Validator.assertProposalProjection(invalid), TypeError);
    }
});

test("{§text-region} EntryReadResult validates one exact client entry projection", () => {
    const result = {
        status: 200 as const,
        entry: {
            entryId: 17,
            target: "session://alice/notes.md",
            channels: {
                body: {
                    content: "hello",
                    contentOffset: 0,
                    contentLength: 5,
                    mimetype: "text/markdown",
                    weight: 3,
                    state: "static" as const,
                },
            },
        },
    };
    assert.equal(Validator.assertEntryReadResult(result), result);

    const failure = {
        status: 404,
        problem: Problems.create(
            "daemon:entry",
            "entry-not-found",
            404,
            "No visible entry exists at the requested target.",
        ),
        entry: null,
    };
    assert.equal(Validator.assertEntryReadResult(failure), failure);

    for (const invalid of [
        { ...result, entry: { ...result.entry, tags: ["research"] } },
        { ...result, entry: { ...result.entry, scope: "workspace" } },
        { ...result, entry: { ...result.entry, workspaceId: 2 } },
        { ...result, entry: { ...result.entry, scheme: "workspace", pathname: "/notes.md" } },
        {
            ...result,
            entry: {
                ...result.entry,
                channels: {
                    body: {
                        ...result.entry.channels.body,
                        contentOffset: 6,
                    },
                },
            },
        },
        { status: failure.status, entry: null },
    ]) {
        assert.throws(
            () => Validator.assertEntryReadResult(invalid),
            /invalid EntryReadResult/,
        );
    }
});

test("{§text-region} ClientEntryWriteResult and ClientEntryFindResult validate structured entry write and find projections", () => {
    const writeRes = {
        entryId: 7,
        target: "session://room/transcript.jsonl",
        channel: "body",
        mimetype: "application/jsonl",
        created: true,
        changed: true,
        bytes: 28,
    };
    assert.equal(Validator.assertClientEntryWriteResult(writeRes), writeRes);
    assert.throws(
        () => Validator.assertClientEntryWriteResult({ ...writeRes, unexpected: true }),
        /invalid ClientEntryWriteResult/,
    );

    const findRes = {
        total: 2,
        truncated: true,
        items: [
            {
                uri: "session://room/transcript.jsonl",
                mimetype: "application/jsonl",
                weight: 12,
                lines: 3,
                matchCount: 2,
                channels: ["readable"],
            },
        ],
    };
    assert.equal(Validator.assertClientEntryFindResult(findRes), findRes);
    assert.throws(
        () => Validator.assertClientEntryFindResult({ ...findRes, items: [{ uri: "", mimetype: null, weight: 0, channels: [] }] }),
        /invalid ClientEntryFindResult/,
    );

    const passiveRead = {
        status: 200 as const,
        entry: {
            entryId: 9,
            target: "telegram:///chats/1/messages.jsonl",
            channels: {
                body: {
                    content: "{\"text\":\"hi\"}\n",
                    contentOffset: 0,
                    contentLength: 14,
                    mimetype: "application/jsonl",
                    weight: 7,
                    state: "passive" as const,
                },
            },
        },
    };
    assert.equal(Validator.assertEntryReadResult(passiveRead), passiveRead);

    const streamRes = {
        entryId: 9,
        target: "telegram:///chats/1/messages.jsonl",
        channel: "body",
        mimetype: "application/jsonl",
        state: "passive" as const,
        firstLine: 1,
        lines: 1,
        retainedBytes: 14,
        created: true,
    };
    assert.equal(Validator.assertPassiveStreamResult(streamRes), streamRes);
    assert.throws(
        () => Validator.assertPassiveStreamResult({ ...streamRes, state: "active" }),
        /invalid PassiveStreamResult/,
    );
});

test("{§text-region} assertPlurnkStatement returns the statement its schema accepts and refuses the rest", () => {
    const note = { op: "note", aside: null, target: null, lineMarker: null, body: "kept", position: UNKNOWN_POSITION };
    assert.equal(Validator.assertPlurnkStatement(note), note);
    assert.throws(() => Validator.assertPlurnkStatement({ op: "note" }), TypeError);
});

test("{§matcher-prefix-claims} Validator: TextLineMarker accepts a five-character Base62 anchor that ordinary LineMarker rejects", () => {
    const lineMarkerSchema = { $ref: "https://schemas.plurnk.xyz/v0/LineMarker.json" };
    const textLineMarkerSchema = { $ref: "https://schemas.plurnk.xyz/v0/TextLineMarker.json" };
    const { valid, errors } = Validator.validateJsonSchemaInstance(textLineMarkerSchema, { marks: ["@aZ09b"] });
    assert.equal(valid, true, JSON.stringify(errors));
    assert.equal(Validator.validateJsonSchemaInstance(lineMarkerSchema, { marks: ["@aZ09b"] }).valid, false);
});

test("{§path-syntax} Validator: ParsedPath accepts local and url decompositions and rejects malformed shapes", () => {
    assert.equal(Validator.validateParsedPath({ kind: "local", raw: "config/foo.xml" }).valid, true);
    assert.equal(Validator.validateParsedPath({
        kind: "url",
        raw: "https://example.com:8080/path?q=1#frag",
        scheme: "https",
        username: null,
        password: null,
        hostname: "example.com",
        port: 8080,
        pathname: "/path",
        query: "q=1",
        fragment: "frag",
    }).valid, true);
    assert.equal(Validator.validateParsedPath({
        kind: "url",
        raw: "session://philosophy",
        scheme: "session",
        username: null,
        password: null,
        hostname: "philosophy",
        port: null,
        pathname: "",
        query: null,
        fragment: null,
    }).valid, true);
    assert.equal(Validator.validateParsedPath({ kind: "remote", raw: "foo" }).valid, false);
    assert.equal(Validator.validateParsedPath({
        kind: "url",
        raw: "https://example.com/",
        scheme: "https",
    }).valid, false);
});

test("{§matcher-prefix-claims} Validator: MatcherBody accepts canonical graph forms, multiline glob/regex patterns, and rejects multiline structural/fts/graph raw input", () => {
    const matcherBodySchema = { $ref: "https://schemas.plurnk.xyz/v0/MatcherBody.json" };
    for (const raw of ["&symbol", "&<symbol", "&>symbol"]) {
        assert.equal(Validator.validateJsonSchemaInstance(matcherBodySchema, { dialect: "graph", raw }).valid, true, raw);
    }
    for (const raw of ["@symbol", "&", "&two symbols", "&symbol\n&other"]) {
        assert.equal(Validator.validateJsonSchemaInstance(matcherBodySchema, { dialect: "graph", raw }).valid, false, raw);
    }
    for (const matcher of [
        { dialect: "xpath", raw: "//one\n//two" },
        { dialect: "jsonpath", raw: "$.one\n$.two" },
        { dialect: "fts", raw: "~one\ntwo" },
    ]) {
        assert.equal(Validator.validateJsonSchemaInstance(matcherBodySchema, matcher).valid, false, matcher.dialect);
    }
    for (const matcher of [
        { dialect: "glob", raw: "one\ntwo" },
        { dialect: "regex", raw: "/one\ntwo/s", pattern: "one\ntwo", flags: "s" },
    ]) {
        assert.equal(Validator.validateJsonSchemaInstance(matcherBodySchema, matcher).valid, true, matcher.dialect);
    }
});

test("{§op-shapes} {§matcher-prefix-claims} {§parse-recovery} {§whitespace-contract} {§contract-representations} PlurnkStatement schema validates operation shapes, scopes, and required fields", () => {
    const matcherOps = new Set(["find", "read", "edit", "kill"]);
    const headersOps = new Set(["find", "read", "edit", "send", "kill"]);
    const attachmentsOps = new Set(["send", "done", "fail"]);
    const baseFields = (op: string) => ({
        op,
        aside: null,
        target: null,
        ...(headersOps.has(op) ? { headers: null } : {}),
        ...(attachmentsOps.has(op) ? { attachments: null } : {}),
        ...(op === "kill" ? { remote: null } : {}),
        lineMarker: null,
        ...(matcherOps.has(op) ? { matcher: null } : {}),
        ...(op === "wait" ? { seconds: null } : {}),
        body: null,
        position: { line: 1, column: 0 },
    });
    const execFields = () => ({
        runtime: "sh",
        aside: null,
        target: null,
        lineMarker: null,
        body: null,
        position: { line: 1, column: 0 },
    });
    const urlTarget = (raw: string, scheme: string, hostname: string, pathname: string) => ({
        kind: "url" as const,
        raw,
        scheme,
        username: null,
        password: null,
        hostname,
        port: null,
        pathname,
        query: null,
        fragment: null,
    });
    const transferFields = (op: "copy" | "move") => ({
        op,
        aside: null,
        source: { target: { kind: "local" as const, raw: "source" }, headers: null, lineMarker: null, matcher: null },
        destination: { target: { kind: "local" as const, raw: "destination" }, headers: null, lineMarker: null, matcher: null },
        position: { line: 1, column: 0 },
    });

    const missingBare = baseFields("bare");
    assert.equal(Validator.validatePlurnkStatement(missingBare).valid, false);
    assert.equal(Validator.validatePlurnkStatement({ ...missingBare, body: "prompt" }).valid, true);
    assert.equal(Validator.validatePlurnkStatement({ ...missingBare, body: "prompt", target: { kind: "local", raw: "prompt.md" } }).valid, true);
    assert.equal(Validator.validatePlurnkStatement({ ...missingBare, body: "prompt", lineMarker: { marks: [1] } }).valid, false);

    for (const op of ["work", "fork"]) {
        const missing = baseFields(op);
        assert.equal(Validator.validatePlurnkStatement(missing).valid, false);
        assert.equal(Validator.validatePlurnkStatement({ ...missing, body: "Do the assigned work" }).valid, true);
    }
    assert.equal(
        Validator.validatePlurnkStatement({
            ...baseFields("fork"),
            body: "Branch from scout",
            from: urlTarget("session://scout", "session", "scout", ""),
        }).valid,
        true,
    );
    assert.equal(
        Validator.validatePlurnkStatement({
            ...baseFields("work"),
            body: "Work has no donor",
            from: urlTarget("session://scout", "session", "scout", ""),
        }).valid,
        false,
    );

    assert.equal(Validator.validatePlurnkStatement({ ...baseFields("wait"), body: null, seconds: 30 }).valid, true);
    assert.equal(Validator.validatePlurnkStatement({ ...execFields(), runtime: "js", target: { kind: "local", raw: "tool.py" }, lineMarker: { marks: [60, 5] } }).valid, true);

    const task = { ...baseFields("wait"), body: null };
    assert.equal(Validator.validatePlurnkStatement(task).valid, true);
    assert.equal(Validator.validatePlurnkStatement({ ...task, seconds: 0 }).valid, true);
    for (const target of [
        { kind: "local" as const, raw: "notes.md" },
        urlTarget("session://child", "session", "child", ""),
        urlTarget("schedule:///rules/reminder", "schedule", "", "/rules/reminder"),
    ]) {
        assert.equal(Validator.validatePlurnkStatement({ ...task, target }).valid, true);
    }
    for (const patch of [
        { target: "schedule:///rules/reminder" },
        { headers: { Authorization: "Bearer x" } },
        { status: 200 },
        { lineMarker: { marks: [1] } },
        { seconds: -1 },
    ]) {
        assert.equal(Validator.validatePlurnkStatement({ ...task, ...patch }).valid, false, JSON.stringify(patch));
    }

    assert.equal(Validator.validatePlurnkStatement({ ...baseFields("find"), lineMarker: { marks: [1, 10] } }).valid, true);

    const copy = transferFields("copy");
    assert.equal(Validator.validatePlurnkStatement(copy).valid, true);
    const { destination: _destination, ...missingDestination } = copy;
    assert.equal(Validator.validatePlurnkStatement(missingDestination).valid, false);
    assert.equal(Validator.validatePlurnkStatement({ ...copy, body: "destination" }).valid, false);
    assert.equal(Validator.validatePlurnkStatement({
        ...copy,
        source: {
            target: urlTarget("session://draft/source", "session", "draft", "/source"),
            headers: { Accept: "text/plain" },
            lineMarker: { marks: [1, 4] },
            matcher: { dialect: "glob", raw: "needle" },
        },
        destination: {
            target: urlTarget("session://archive/draft", "session", "archive", "/draft"),
            headers: { "Content-Type": "text/plain" },
            lineMarker: { marks: [12, 5, 12, 5] },
            matcher: null,
        },
    }).valid, true);

    assert.equal(Validator.validatePlurnkStatement({ ...baseFields("send"), body: "just a string" }).valid, false);
    for (const op of ["done", "fail"]) {
        assert.equal(Validator.validatePlurnkStatement(baseFields(op)).valid, true, `${op} accepts empty body`);
        assert.equal(Validator.validatePlurnkStatement({ ...baseFields(op), body: { raw: "done", json: null }, attachments: ["report.pdf"] }).valid, true, `${op} accepts SendBody and attachments`);
        assert.equal(Validator.validatePlurnkStatement({ ...baseFields(op), lineMarker: { marks: [1] } }).valid, false, `${op} refuses lineMarker`);
    }
    assert.equal(Validator.validatePlurnkStatement({ ...baseFields("edit"), body: "some markdown content" }).valid, true);
    assert.equal(Validator.validatePlurnkStatement({ ...baseFields("edit"), body: { dialect: "glob", raw: "*.xml" } }).valid, false);
    assert.equal(Validator.validatePlurnkStatement({ ...baseFields("DROP") }).valid, false);

    const missingPos: Record<string, unknown> = baseFields("edit");
    delete missingPos.position;
    assert.equal(Validator.validatePlurnkStatement(missingPos).valid, false);
    assert.equal(Validator.validatePlurnkStatement({ ...baseFields("edit"), surprise: "field" }).valid, false);
});

test("{§contract-representations}: dynamic schemas resolve contracts-owned references", () => {
    assert.doesNotThrow(() => Validator.assertJsonSchemaInstance(
        "MCP extension input",
        {
            type: "object",
            required: ["oauth"],
            additionalProperties: false,
            properties: {
                oauth: { $ref: "https://schemas.plurnk.xyz/v0/McpOAuth.json" },
            },
        },
        { oauth: { type: "oauth", redirectUrl: "http://127.0.0.1:8765/callback" } },
    ));
});

test("{§notifications} {§application-session-observation} {§provider-request-accounting} DaemonNotificationEnvelope and /v0/ Provider schemas validate discrete events and reject retired or sub-turn stream events", () => {
    for (const ref of [
        "https://schemas.plurnk.xyz/v0/ProviderAccounting.json",
        "https://schemas.plurnk.xyz/v0/ProviderCost.json",
        "https://schemas.plurnk.xyz/v0/ProviderRequestAccounting.json",
        "https://schemas.plurnk.xyz/v0/ProviderUsage.json",
    ]) {
        assert.notEqual(Validator.schemaByRef(ref), null, ref);
    }
    const validFunctionality = {
        specversion: "1.0" as const,
        id: "cafebabe1234:1",
        source: "plurnk:///workspaces/4",
        type: "xyz.plurnk.functionality.changed" as const,
        time: "2023-11-14T22:13:20.000Z",
        datacontenttype: "application/json" as const,
        workspaceid: 4,
        data: { workspaceId: 4, sessionId: null, family: "schedule" },
    };
    const validGateSettled = {
        specversion: "1.0" as const,
        id: "cafebabe1234:2",
        source: "plurnk:///workspaces/4/sessions/7",
        type: "xyz.plurnk.loop.gate-settled" as const,
        time: "2023-11-14T22:13:20.001Z",
        datacontenttype: "application/json" as const,
        workspaceid: 4,
        sessionid: 7,
        data: { kind: "proposal", sessionId: 7, loopId: 9, logEntryId: 12, decision: "accept", outcome: "approved" },
    };
    const validLoopStarted = {
        specversion: "1.0" as const,
        id: "cafebabe1234:3",
        source: "plurnk:///workspaces/4/sessions/7",
        type: "xyz.plurnk.loop.started" as const,
        time: "2023-11-14T22:13:20.002Z",
        datacontenttype: "application/json" as const,
        workspaceid: 4,
        sessionid: 7,
        data: { sessionId: 7, loopId: 9, loopSeq: 1, opening: "Inspect notification schema" },
    };
    const validLoopParked = {
        specversion: "1.0" as const,
        id: "cafebabe1234:4",
        source: "plurnk:///workspaces/4/sessions/7",
        type: "xyz.plurnk.loop.parked" as const,
        time: "2023-11-14T22:13:20.003Z",
        datacontenttype: "application/json" as const,
        workspaceid: 4,
        sessionid: 7,
        data: { sessionId: 7, loopId: 9, loopSeq: 1, status: 202 },
    };
    const validWorkspaceArchived = {
        specversion: "1.0" as const,
        id: "cafebabe1234:5",
        source: "plurnk:///workspaces/4",
        type: "xyz.plurnk.workspace.archived" as const,
        time: "2023-11-14T22:13:20.004Z",
        datacontenttype: "application/json" as const,
        workspaceid: 4,
        data: { id: 4, archivedAt: "2026-11-10T00:00:00.000Z" },
    };
    const validStreamConcluded = {
        specversion: "1.0" as const,
        id: "cafebabe1234:6",
        source: "plurnk:///workspaces/4/sessions/7",
        type: "xyz.plurnk.stream.concluded" as const,
        time: "2023-11-14T22:13:20.005Z",
        datacontenttype: "application/json" as const,
        workspaceid: 4,
        sessionid: 7,
        data: {
            sessionId: 7,
            entryId: 11,
            target: "exec:///sh/01234567",
            subscriptionId: 2,
            result: { status: 200 },
            scheme: "exec",
            summary: "exec:///sh/01234567 completed (exit 0)",
            wakeAction: "wake-pending",
            loopSeq: 1,
            turnSeq: 2,
            sequence: 3,
        },
    };
    const validSessionPolicy = {
        specversion: "1.0" as const,
        id: "cafebabe1234:7",
        source: "plurnk:///workspaces/4/sessions/7",
        type: "xyz.plurnk.session.policy" as const,
        time: "2023-11-14T22:13:20.006Z",
        datacontenttype: "application/json" as const,
        workspaceid: 4,
        sessionid: 7,
        data: { sessionId: 7, model: null, childModel: null, persona: null },
    };
    const validSessionReplied = {
        specversion: "1.0" as const,
        id: "cafebabe1234:8",
        source: "plurnk:///workspaces/4/sessions/7",
        type: "xyz.plurnk.session.replied" as const,
        time: "2023-11-14T22:13:20.007Z",
        datacontenttype: "application/json" as const,
        workspaceid: 4,
        sessionid: 7,
        data: {
            sessionId: 7,
            workspaceName: "alpha",
            sessionName: "main",
            loopId: 9,
            loopSeq: 1,
            op: "done",
            uri: "log:///1/1/1/done",
            reply: {
                id: 1,
                coordinate: "1/1/1",
                completion: 200,
                at: 1700000000007,
                excerpt: "ok",
                continued: false,
            },
            repliedToActors: [{ id: "hazool17", handle: "hazool17" }],
            repliedToMessageIds: ["msg-hazool-1"],
        },
    };
    const validSnapshot = {
        specversion: "1.0" as const,
        id: "cafebabe1234:0",
        source: "plurnk:///",
        type: "xyz.plurnk.notifications.snapshot" as const,
        time: "2023-11-14T22:13:20.000Z",
        datacontenttype: "application/json" as const,
        data: {
            reason: "initial",
            epoch: "cafebabe1234",
            latestId: 0,
            workspaces: [{ id: 4, name: "alpha", projectRoot: null, projectLabel: null }],
            sessions: [
                {
                    workspaceId: 4,
                    id: 7,
                    name: "root",
                    parentSessionId: null,
                    parentName: null,
                    parentOrigin: null,
                    kind: "root",
                    lifecycle: "idle",
                    gates: 0,
                    reply: null,
                },
            ],
            proposals: [],
            interactions: [],
            omitted: 0,
        },
    };
    const validResync = {
        specversion: "1.0" as const,
        id: "cafebabe1234:12",
        source: "plurnk:///",
        type: "xyz.plurnk.notifications.resync" as const,
        time: "2023-11-14T22:13:20.008Z",
        datacontenttype: "application/json" as const,
        data: {
            reason: "evicted",
            epoch: "cafebabe1234",
            latestId: 12,
        },
    };
    for (const value of [
        validFunctionality,
        validGateSettled,
        validLoopStarted,
        validLoopParked,
        validWorkspaceArchived,
        validStreamConcluded,
        validSessionPolicy,
        validSessionReplied,
        validSnapshot,
        validResync,
    ]) {
        assert.deepEqual(Validator.assertDaemonNotification(value), value);
        assert.equal(Validator.validateDaemonNotification(value).valid, true);
    }
    for (const invalid of [
        { ...validFunctionality, type: "stream/event" },
        { ...validFunctionality, type: "reasoning/event" },
        { ...validFunctionality, type: "log/entry" },
        { ...validFunctionality, specversion: "0.3" },
        { ...validFunctionality, id: "" },
        { ...validFunctionality, workspaceid: null },
        { ...validGateSettled, data: { kind: "proposal", sessionId: 7, loopId: 9, logEntryId: 12, decision: "maybe", outcome: "approved" } },
        { ...validLoopParked, data: { sessionId: 7, loopId: 9, loopSeq: 1, status: 200 } },
        { ...validWorkspaceArchived, data: { id: 4 } },
        { ...validStreamConcluded, data: { ...validStreamConcluded.data, loopSeq: "1" } },
        { ...validSessionPolicy, data: { sessionId: 7, model: null } },
        { ...validSessionReplied, data: { ...validSessionReplied.data, reply: { ...validSessionReplied.data.reply, completion: 500 } } },
    ]) {
        assert.equal(Validator.validateDaemonNotification(invalid).valid, false, JSON.stringify(invalid));
    }
});
});

describe("PlurnkParseError", () => {
test("{§parse-recovery}: a warning preserves whether an attempted operation was omitted", () => {
    const omitted = new PlurnkParseError(1, 2, "parser", "Operation omitted.", "warning", undefined, true);
    assert.equal(omitted.operationOmitted, true);
    assert.deepEqual(omitted.toJSON(), {
        line: 1, column: 2, source: "parser", severity: "warning", message: "Operation omitted.", operationOmitted: true,
    });
    const recovered = new PlurnkParseError(1, 2, "parser", "Operation recovered.", "warning");
    assert.equal(recovered.operationOmitted, false);
    assert.deepEqual(recovered.toJSON(), {
        line: 1, column: 2, source: "parser", severity: "warning", message: "Operation recovered.",
    });
});

test("{§op-shapes} ExecStatement validates optional structural env records with shell-identifier keys and string values", () => {
    const base = {
        runtime: "python3" as const,
        aside: null,
        target: { kind: "local" as const, raw: "manage.py" },
        lineMarker: null,
        body: "test",
        position: UNKNOWN_POSITION,
    };
    assert.equal(Validator.validatePlurnkStatement(base).valid, true);
    assert.equal(
        Validator.validatePlurnkStatement({ ...base, env: { DJANGO_SETTINGS_MODULE: "tests.settings", _DEBUG: "0" } }).valid,
        true,
    );
    for (const invalidEnv of [
        null,
        "DJANGO_SETTINGS_MODULE=tests.settings",
        ["DJANGO_SETTINGS_MODULE=tests.settings"],
        { DJANGO_SETTINGS_MODULE: 1 },
        { "9BAD": "x" },
        { "BAD-KEY": "x" },
    ]) {
        assert.equal(
            Validator.validatePlurnkStatement({ ...base, env: invalidEnv }).valid,
            false,
            JSON.stringify(invalidEnv),
        );
    }
});

test("{§proposal-and-model-contracts} {§notifications} xyz.plurnk.config.changed CloudEvents 1.0 envelope and ModelProvidersResult validate cleanly", () => {
    const validConfigChanged = {
        specversion: "1.0",
        id: "10",
        source: "plurnk:///",
        type: "xyz.plurnk.config.changed",
        time: "2023-11-14T22:13:20.010Z",
        datacontenttype: "application/json",
        data: { workspaceId: null, scope: "service", key: "OPENROUTER_API_KEY" },
    };
    assert.equal(Validator.validateDaemonNotification(validConfigChanged).valid, true);
    assert.equal(Validator.assertDaemonNotification(validConfigChanged).type, "xyz.plurnk.config.changed");
    assert.equal(
        Validator.assertModelProvidersResult({
            providers: [
                {
                    provider: "openrouter",
                    providerName: "OpenRouter",
                    ready: false,
                    readiness: { ready: false, causes: [{ kind: "credential", alternatives: [["OPENROUTER_API_KEY"]] }] },
                    credentialKeys: [
                        { key: "OPENROUTER_API_KEY", secret: true, configured: false, editable: true },
                    ],
                    baseUrlKey: { key: "PLURNK_PROVIDERS_PROVIDER_OPENROUTER_BASE_URL", secret: false, configured: false, editable: true },
                },
            ],
        }).providers.length,
        1,
    );
    assert.throws(() => Validator.assertModelProvidersResult({
        providers: [
            {
                provider: "openrouter",
                providerName: "OpenRouter",
                ready: true,
                readiness: { ready: false, causes: [{ kind: "credential", alternatives: [["OPENROUTER_API_KEY"]] }] },
                credentialKeys: [],
            },
        ],
    }), /ready must match readiness\.ready/u);
});
});

describe("guards", () => {
test("{§text-region} isRecord admits exactly a non-null, non-array object", () => {
    assert.equal(isRecord({}), true);
    assert.equal(isRecord({ a: 1 }), true);
    assert.equal(isRecord(Object.create(null)), true);
    for (const other of [null, undefined, [], [1], "x", 1, true, () => {}]) assert.equal(isRecord(other), false, String(other));
});

test("{§text-region} isSafeInteger admits exactly a safe integer", () => {
    assert.equal(isSafeInteger(0), true);
    assert.equal(isSafeInteger(-3), true);
    assert.equal(isSafeInteger(Number.MAX_SAFE_INTEGER), true);
    for (const other of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "1", null, undefined, true]) {
        assert.equal(isSafeInteger(other), false, String(other));
    }
});

test("{§text-region} errnoCode reads the string code an error or object carries, and nothing else", () => {
    assert.equal(errnoCode(Object.assign(new Error("gone"), { code: "ENOENT" })), "ENOENT");
    assert.equal(errnoCode({ code: "ABORT_ERR" }), "ABORT_ERR");
    for (const [index, other] of [new Error("plain"), { code: 2 }, "ENOENT", null, undefined, 3].entries()) {
        assert.equal(errnoCode(other), undefined, `case ${index}`);
    }
});
});

describe("types", () => {
test("{§path-syntax}: accepts exact ASCII session identifiers, hashes, and UUIDs", () => {
    for (const name of [
        "a", "A", "0", "approach_a", "Approach_A", "brisk-otter", "3com",
        "trail-", "trail_", "self", "plurnk", "PLURNK", "01abcdef",
        "0f25c39a-a85d-46c8-b073-7f61a477e807", "A".repeat(63), `0${"_".repeat(62)}`,
    ]) {
        assert.equal(SESSION_NAME.test(name), true, JSON.stringify(name));
    }
});

test("{§path-syntax}: rejects reserved-leading, oversized, and non-identifier spellings", () => {
    for (const name of [
        "", "_plurnk", "_a", "-a", "a".repeat(64), "dot.name", "~",
        "sp ace", " leading", "trailing ", "é", "a/b", "a:b", "a@b", "a%62",
        "a?b", "a#b", "a\n", "a\r", "a\t", "a\0",
    ]) {
        assert.equal(SESSION_NAME.test(name), false, JSON.stringify(name));
    }
});

test("{§application-session-observation} ServiceStorageStatus and ServiceStorageReclaimResult validate storage contracts", () => {
    const status = {
        state: "pressure" as const,
        scope: "auto" as const,
        quotaBytes: 536_870_912,
        pressureThreshold: 0.8,
        headroomBytes: 8_388_608,
        usedBytes: 459_276_288,
        percent: 85,
        reclaimableBytes: 18_874_368,
        breakdown: {
            filesBytes: 298_000_000,
            extendedBytes: 64_000_000,
            sessionsBytes: 58_000_000,
            otherBytes: 39_276_288,
        },
        workspaces: [
            {
                id: 1,
                name: "default",
                projectRoot: "/srv/workspaces/default",
                projectLabel: "/srv/workspaces/default",
                archived: false,
                updatedAt: "2026-12-01T18:00:00.000Z",
                filesInScope: true,
                filesBytes: 298_000_000,
                extendedBytes: 64_000_000,
                sessionsBytes: 58_000_000,
                otherBytes: 24_000_000,
                totalBytes: 444_000_000,
                quotaBytes: null,
                state: "unlimited" as const,
                percent: null,
            },
        ],
        largest: [
            {
                kind: "dir" as const,
                workspaceId: 1,
                workspace: "default",
                path: "rockford/",
                bytes: 220_200_960,
                modifiedAt: "2026-11-04T18:12:00.000Z",
            },
            {
                kind: "entry" as const,
                workspaceId: 1,
                workspace: "default",
                path: "workspace:///notes.md",
                bytes: 1_048_576,
                updatedAt: "2026-12-01T18:00:00.000Z",
            },
        ],
        measuredAt: "2026-12-01T18:30:00.000Z",
    };
    assert.equal(Validator.validateServiceStorageStatus(status).valid, true);
    assert.equal(Validator.assertServiceStorageStatus(status), status);
    assert.throws(() => Validator.assertServiceStorageStatus({ ...status, state: "full" }), TypeError);

    const reclaim = {
        bytesBefore: 459_276_288,
        bytesAfter: 440_401_920,
        reclaimedBytes: 18_874_368,
        retiredPackets: 12,
        retiredResponses: 8,
        collectedItems: 20,
        collectedDerivations: 2,
        collectedContents: 15,
        reclaimedPages: 4608,
        status: { ...status, usedBytes: 440_401_920, percent: 82 },
    };
    assert.equal(Validator.validateServiceStorageReclaimResult(reclaim).valid, true);
    assert.equal(Validator.assertServiceStorageReclaimResult(reclaim), reclaim);
    assert.throws(() => Validator.assertServiceStorageReclaimResult({ ...reclaim, reclaimedBytes: -1 }), TypeError);
});

test("{§application-session-observation} {§provider-request-accounting} ServiceUsageStatus validates usage rollups, chronological days, and unique model buckets", () => {
    assert.notEqual(Validator.schemaByRef("https://schemas.plurnk.xyz/v0/ServiceUsageStatus.json"), null);
    const zeroUsage = {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        inputTokenDetails: { noCacheTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        outputTokenDetails: { textTokens: 0, reasoningTokens: 0 },
    };
    const status = {
        workspace: { id: 2, name: "research" },
        windowDays: 2,
        timeZone: "America/New_York",
        from: "2026-12-05",
        through: "2026-12-06",
        measuredAt: "2026-12-06T19:00:00.000Z",
        lifetime: {
            requests: 5,
            prompts: 2,
            sessions: 1,
            activeDays: 2,
            usage: null,
            knownUsage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
            costUsd: null,
            knownCostUsd: "0.0125",
        },
        window: {
            requests: 5,
            prompts: 2,
            sessions: 1,
            activeDays: 2,
            usage: null,
            knownUsage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
            costUsd: null,
            knownCostUsd: "0.0125",
        },
        days: [
            {
                date: "2026-12-05",
                requests: 0,
                prompts: 0,
                sessions: 0,
                usage: zeroUsage,
                knownUsage: zeroUsage,
                costUsd: "0",
                knownCostUsd: "0",
            },
            {
                date: "2026-12-06",
                requests: 5,
                prompts: 2,
                sessions: 1,
                usage: null,
                knownUsage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
                costUsd: null,
                knownCostUsd: "0.0125",
            },
        ],
        models: [
            {
                provider: "deepseek",
                model: "deepseek-reasoner",
                requests: 5,
                prompts: 2,
                todayTokens: 1500,
                usage: null,
                knownUsage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
                costUsd: null,
                knownCostUsd: "0.0125",
            },
        ],
    };
    assert.equal(Validator.validateServiceUsageStatus(status).valid, true);
    assert.equal(Validator.assertServiceUsageStatus(status), status);
    assert.throws(() => Validator.assertServiceUsageStatus({ ...status, measuredAt: "not-a-date" }), TypeError);
    assert.throws(() => Validator.assertServiceUsageStatus({ ...status, windowDays: 3 }), TypeError);
    assert.throws(() => Validator.assertServiceUsageStatus({ ...status, from: "2026-12-04" }), TypeError);
    assert.throws(
        () => Validator.assertServiceUsageStatus({
            ...status,
            from: "2026-12-06",
            days: [status.days[1], status.days[0]],
        }),
        TypeError,
    );
    assert.throws(
        () => Validator.assertServiceUsageStatus({
            ...status,
            models: [status.models[0], status.models[0]],
        }),
        TypeError,
    );
});

test("{§workspace-files} WorkspaceFile* and workspace/file-changed schemas validate canonical payloads and reject malformed ones", () => {
    const rev = { hash: "a".repeat(64), fingerprint: "1:2:3:4:5:6:7:8:1" };
    assert.equal(Validator.assertWorkspaceFileRevision(rev), rev);
    assert.throws(() => Validator.assertWorkspaceFileRevision({ hash: "", fingerprint: "x" }), TypeError);

    const list = {
        projectRootKind: "project" as const,
        total: 1,
        offset: 0,
        items: [{
            path: "docs/bylaws.md",
            sizeBytes: 420,
            mimetype: "text/markdown",
            editable: true,
            writable: true,
            rule: "git:**",
            mtimeMs: 1733000000000,
            revision: rev,
        }],
    };
    assert.equal(Validator.assertWorkspaceFilesListResult(list), list);
    assert.throws(() => Validator.assertWorkspaceFilesListResult({ ...list, projectRootKind: "virtual" }), TypeError);
    assert.throws(() => Validator.assertWorkspaceFilesListResult({ ...list, total: 2 }), TypeError, "omitting nextOffset before total fails");
    assert.throws(() => Validator.assertWorkspaceFilesListResult({ ...list, nextOffset: 1 }), TypeError, "nextOffset at total fails");
    assert.equal(Validator.assertWorkspaceFilesListResult({ ...list, total: 2, nextOffset: 1 }).nextOffset, 1);

    const read = { path: "docs/bylaws.md", mimetype: "text/markdown", sizeBytes: 12, writable: true, revision: rev, content: "# Bylaws\n" };
    assert.equal(Validator.assertWorkspaceFileReadResult(read), read);
    assert.throws(() => Validator.assertWorkspaceFileReadResult({ ...read, sizeBytes: -1 }), TypeError);

    const write = { path: "docs/bylaws.md", created: false, sizeBytes: 12, mimetype: "text/markdown", revision: rev };
    assert.equal(Validator.assertWorkspaceFileWriteResult(write), write);

    const move = { from: "docs/draft.md", to: "docs/bylaws.md", sizeBytes: 12, mimetype: "text/markdown", revision: rev };
    assert.equal(Validator.assertWorkspaceFileMoveResult(move), move);

    const del = { path: "docs/bylaws.md", reclaimedBytes: 4096 };
    assert.equal(Validator.assertWorkspaceFileDeleteResult(del), del);

    const fileChanged = {
        specversion: "1.0" as const,
        id: "7",
        source: "plurnk:///workspaces/3",
        type: "xyz.plurnk.workspace.file-changed" as const,
        time: "2024-11-30T19:33:20.000Z",
        datacontenttype: "application/json" as const,
        workspaceid: 3,
        data: {
            workspaceId: 3,
            paths: ["docs/bylaws.md"],
            source: "model" as const,
            event: "write" as const,
        },
    };
    assert.equal(Validator.validateDaemonNotification(fileChanged).valid, true);
    const clientFileChanged = {
        ...fileChanged,
        data: { ...fileChanged.data, source: "client" as const, actor: "alice" },
    };
    assert.equal(Validator.validateDaemonNotification(clientFileChanged).valid, true);
    assert.throws(
        () => Validator.assertDaemonNotification({ ...fileChanged, data: { ...fileChanged.data, actor: "" } }),
        TypeError,
    );
    assert.throws(
        () => Validator.assertDaemonNotification({ ...fileChanged, data: { ...fileChanged.data, paths: [] } }),
        TypeError,
    );
});

test("{§diagnostic-observation} {§op-shapes} validateOutputSchemaDefinition and formatSchemaIssues validate JSON Schema 2020-12 definitions and project leaf issues", () => {
    const valid = Validator.validateOutputSchemaDefinition({
        type: "object",
        additionalProperties: false,
        required: ["summary", "items"],
        properties: {
            summary: { type: "string", minLength: 1 },
            items: { type: "array", items: { $ref: "#/$defs/item" } },
        },
        $defs: {
            item: {
                type: "object",
                required: ["count"],
                properties: {
                    count: { type: "integer", minimum: 0 },
                },
            },
        },
    });
    assert.equal(valid.ok, true);
    if (!valid.ok) throw new Error("expected valid schema");

    for (const invalid of [
        null,
        "object",
        [],
        { type: "strng" },
        { type: [] },
        { type: ["string", "string"] },
        { required: "summary" },
        { enum: [] },
        { pattern: "[unclosed" },
        { minLength: 5, maxLength: 2 },
        { multipleOf: 0 },
        { properties: { bad: { $ref: "#/$defs/missing" } } },
        { allOf: [] },
    ]) {
        const res = Validator.validateOutputSchemaDefinition(invalid);
        assert.equal(res.ok, false, JSON.stringify(invalid));
    }

    const mismatch = Validator.validateOutputSchemaInstance(valid.schema, {
        summary: "",
        items: [{ count: -1 }],
        extra: true,
    });
    assert.equal(mismatch.valid, false);
    if (mismatch.valid) throw new Error("expected invalid instance");
    const { issues } = mismatch;
    assert.equal(issues.some((issue) => issue.path === "#/summary" && issue.keyword === "minLength"), true);
    assert.equal(issues.some((issue) => issue.path === "#/items/0/count" && issue.keyword === "minimum"), true);
    assert.equal(issues.some((issue) => issue.path === "#/extra" || issue.keyword === "additionalProperties"), true);
    assert.equal(issues.some((issue) => issue.keyword === "properties"), false);
});

test("{§contract-representations} {§provider-request-accounting} {§application-session-observation} Validator validates ScimUser, ClientInteractionProjection targetActor, and multi-actor notification payloads", () => {
    assert.notEqual(Validator.schemaByRef("https://schemas.plurnk.xyz/v0/ScimUser.json"), null);
    const scimUser = {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:User", "https://plurnk.xyz/scim/ext"] as [string, ...string[]],
        id: "auth0|507f1f77",
        userName: "alice",
        displayName: "Alice Smith",
        active: true,
        timezone: "UTC",
        photos: [{ value: "https://example.com/alice.png", type: "photo", primary: true }],
        meta: {
            resourceType: "User" as const,
            created: "2026-12-21T00:00:00.000Z",
            lastModified: "2026-12-21T00:00:00.000Z",
        },
        "https://plurnk.xyz/scim/ext": { role: "reviewer" },
    };
    assert.equal(Validator.validateScimUser(scimUser).valid, true);
    assert.equal(Validator.assertScimUser(scimUser), scimUser);

    assert.equal(Validator.validateScimUser({ ...scimUser, unknownKey: 1 }).valid, false);
    assert.equal(
        Validator.validateScimUser({
            ...scimUser,
            photos: [{ value: "javascript:alert(1)", primary: true }],
        }).valid,
        false,
    );
    assert.throws(() => Validator.assertScimUser({ ...scimUser, id: "operator" }), TypeError);
    assert.throws(() => Validator.assertScimUser({ ...scimUser, timezone: "Not/A_Zone" }), TypeError);

    const interaction = {
        interactionId: 1,
        sessionId: 2,
        loopId: 3,
        turnId: 4,
        recipient: "acp://auth0%7C507f1f77",
        originMessageId: "msg-1",
        targetActor: { id: "auth0|507f1f77", handle: "alice", name: "Alice Smith" },
        request: {
            toolName: "question",
            mode: "form" as const,
            message: "Approve deployment?",
            requestedSchema: { type: "object" },
        },
    };
    assert.equal(Validator.assertClientInteractionProjection(interaction), interaction);
    assert.throws(
        () =>
            Validator.assertClientInteractionProjection({
                ...interaction,
                targetActor: { id: "auth0|507f1f77" },
            }),
        TypeError,
    );

    const sessionCreated = {
        specversion: "1.0" as const,
        id: "10",
        source: "plurnk:///workspaces/1/sessions/42",
        type: "xyz.plurnk.session.created" as const,
        time: "2024-11-30T19:33:20.000Z",
        datacontenttype: "application/json" as const,
        workspaceid: 1,
        sessionid: 42,
        data: {
            id: 42,
            workspaceId: 1,
            workspaceName: "gookie",
            projectRoot: null,
            projectLabel: null,
            name: "room",
            parentSessionId: null,
            origin: "model" as const,
            kind: "root" as const,
            lifecycle: "idle" as const,
            persona: "triage",
            visibility: "actor" as const,
            capabilityScope: ["files:read", "net:read"],
        },
    };
    assert.equal(Validator.validateDaemonNotification(sessionCreated).valid, true);

    const sessionPolicy = {
        specversion: "1.0" as const,
        id: "11",
        source: "plurnk:///workspaces/1/sessions/42",
        type: "xyz.plurnk.session.policy" as const,
        time: "2024-11-30T19:33:20.001Z",
        datacontenttype: "application/json" as const,
        workspaceid: 1,
        sessionid: 42,
        data: {
            sessionId: 42,
            model: null,
            childModel: null,
            persona: null,
            visibility: "workspace" as const,
            capabilityScope: null,
        },
    };
    assert.equal(Validator.validateDaemonNotification(sessionPolicy).valid, true);

    const loopStarted = {
        specversion: "1.0" as const,
        id: "12",
        source: "plurnk:///workspaces/1/sessions/42",
        type: "xyz.plurnk.loop.started" as const,
        time: "2024-11-30T19:33:20.002Z",
        datacontenttype: "application/json" as const,
        workspaceid: 1,
        sessionid: 42,
        data: {
            sessionId: 42,
            loopId: 7,
            loopSeq: 1,
            actor: { id: "auth0|507f1f77", handle: "alice", name: "Alice Smith" },
            actors: [{ id: "auth0|507f1f77", handle: "alice", name: "Alice Smith" }],
        },
    };
    assert.equal(Validator.validateDaemonNotification(loopStarted).valid, true);
});
});
