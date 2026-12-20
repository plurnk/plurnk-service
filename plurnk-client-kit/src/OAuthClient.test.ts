import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
    BrowserOAuthClient,
    OIDC_GRANT_STORAGE_KEY,
    OIDC_PKCE_STORAGE_KEY,
    SingleFlightRefresh,
    buildAuthorizationServerMetadataUrls,
    discoverAuthorizationServerMetadata,
    discoverProtectedResourceMetadata,
    generatePkcePair,
    isAllowedOAuthUrl,
    normalizeOAuthReturnTo,
    parseJwtExpiresAt,
    parseWwwAuthenticateResourceMetadata,
    resolveTokenExpiresAt,
    selectOAuthBearerToken,
    withOAuthAccessTokenQuery,
    type OAuthLockCoordinator,
    type OAuthStorageLike,
} from "./OAuthClient.ts";
import { Validator } from "@plurnk/plurnk-contracts";

test("{§client-oauth-pkce} validates OAuth URLs, parses WWW-Authenticate, builds RFC 8414 path-aware metadata URLs, and discovers metadata", async () => {
    assert.equal(isAllowedOAuthUrl("https://auth.example.com/realms/main"), true);
    assert.equal(isAllowedOAuthUrl("http://127.0.0.1:8080/oauth"), true);
    assert.equal(isAllowedOAuthUrl("http://localhost:8080/oauth"), true);
    assert.equal(isAllowedOAuthUrl("http://[::1]:8080/oauth"), true);
    assert.equal(isAllowedOAuthUrl("http://auth.example.com/oauth"), false);
    assert.equal(isAllowedOAuthUrl("https://user:pass@auth.example.com"), false);
    assert.equal(isAllowedOAuthUrl("not-a-url"), false);

    assert.equal(
        parseWwwAuthenticateResourceMetadata(
            'Bearer realm="plurnk", resource_metadata="https://plurnk.example.com/.well-known/oauth-protected-resource"',
        ),
        "https://plurnk.example.com/.well-known/oauth-protected-resource",
    );
    assert.equal(
        parseWwwAuthenticateResourceMetadata('Bearer resource_metadata="http://evil.example/meta"'),
        null,
    );

    assert.deepEqual(buildAuthorizationServerMetadataUrls("https://idp.example.com/realms/dev"), [
        "https://idp.example.com/.well-known/oauth-authorization-server/realms/dev",
        "https://idp.example.com/realms/dev/.well-known/openid-configuration",
    ]);
    assert.deepEqual(buildAuthorizationServerMetadataUrls("https://idp.example.com"), [
        "https://idp.example.com/.well-known/oauth-authorization-server",
        "https://idp.example.com/.well-known/openid-configuration",
    ]);

    const fakeFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === "https://plurnk.example.com/.well-known/oauth-protected-resource") {
            return new Response(
                JSON.stringify({
                    resource: "https://plurnk.example.com",
                    authorization_servers: ["https://idp.example.com/realms/dev"],
                    scopes_supported: ["openid", "profile"],
                    client_id: "plurnk-cli",
                    redirect_uri: "http://127.0.0.1/callback",
                }),
                { status: 200 },
            );
        }
        if (url === "https://idp.example.com/.well-known/oauth-authorization-server/realms/dev") {
            return new Response("Not Found", { status: 404 });
        }
        if (url === "https://idp.example.com/realms/dev/.well-known/openid-configuration") {
            return new Response(
                JSON.stringify({
                    issuer: "https://idp.example.com/realms/dev",
                    authorization_endpoint: "https://idp.example.com/realms/dev/authorize",
                    token_endpoint: "https://idp.example.com/realms/dev/token",
                    registration_endpoint: "https://idp.example.com/realms/dev/register",
                    revocation_endpoint: "https://idp.example.com/realms/dev/revoke",
                    code_challenge_methods_supported: ["S256"],
                }),
                { status: 200 },
            );
        }
        return new Response("Not Found", { status: 404 });
    };

    const resource = await discoverProtectedResourceMetadata("https://plurnk.example.com", fakeFetch);
    assert.equal(resource.clientId, "plurnk-cli");
    assert.deepEqual(resource.authorizationServers, ["https://idp.example.com/realms/dev"]);

    const asMeta = await discoverAuthorizationServerMetadata("https://idp.example.com/realms/dev", fakeFetch);
    assert.equal(asMeta.tokenEndpoint, "https://idp.example.com/realms/dev/token");
    assert.equal(asMeta.registrationEndpoint, "https://idp.example.com/realms/dev/register");
    assert.equal(asMeta.revocationEndpoint, "https://idp.example.com/realms/dev/revoke");

    await assert.rejects(
        () =>
            discoverAuthorizationServerMetadata("https://idp.example.com", async () =>
                new Response(
                    JSON.stringify({
                        issuer: "https://other.example.com",
                        authorization_endpoint: "https://idp.example.com/auth",
                        token_endpoint: "https://idp.example.com/token",
                    }),
                    { status: 200 },
                )),
        /issuer mismatch/u,
    );
});

test("{§client-oauth-pkce} generates S256 PKCE pairs, preserves short-lived expires_in and JWT exp, and deduplicates concurrent refreshes", async () => {
    const pkce = await generatePkcePair();
    assert.equal(pkce.codeChallengeMethod, "S256");
    assert.ok(pkce.codeVerifier.length >= 43);
    assert.ok(pkce.codeChallenge.length >= 43);
    assert.notEqual(pkce.codeVerifier, pkce.codeChallenge);

    const payloadB64 = Buffer.from(JSON.stringify({ sub: "alice", exp: 1_900_000_005 })).toString("base64url");
    const jwt = `eyJhbGciOiJSUzI1NiJ9.${payloadB64}.sig`;
    assert.equal(parseJwtExpiresAt(jwt), 1_900_000_005_000);
    assert.equal(parseJwtExpiresAt("opaque-token"), null);

    // Short TTL (5s) is preserved faithfully, never inflated to 60s
    assert.equal(resolveTokenExpiresAt(5, jwt, 1_000_000), 1_005_000);
    assert.equal(resolveTokenExpiresAt(undefined, jwt, 1_000_000), 1_900_000_005_000);
    assert.equal(resolveTokenExpiresAt(undefined, "opaque", 1_000_000), undefined);

    const singleFlight = new SingleFlightRefresh<number>();
    let calls = 0;
    const gate = Promise.withResolvers<number>();
    const p1 = singleFlight.run("https://plurnk.example.com", () => {
        calls += 1;
        return gate.promise;
    });
    const p2 = singleFlight.run("https://plurnk.example.com", async () => {
        calls += 1;
        return 999;
    });
    assert.equal(singleFlight.has("https://plurnk.example.com"), true);
    gate.resolve(42);
    assert.deepEqual(await Promise.all([p1, p2]), [42, 42]);
    assert.equal(calls, 1);
    assert.equal(singleFlight.has("https://plurnk.example.com"), false);
    assert.equal(resolveTokenExpiresAt("12", "opaque", 1_000_000), 1_012_000);
});

const createMemoryStorage = (): OAuthStorageLike & { readonly map: Map<string, string> } => {
    const map = new Map<string, string>();
    return {
        map,
        getItem: (key) => map.get(key) ?? null,
        setItem: (key, value) => { map.set(key, value); },
        removeItem: (key) => { map.delete(key); },
    };
};

const createMockLocks = (): OAuthLockCoordinator => {
    const queues = new Map<string, Promise<void>>();
    return {
        async request<T>(name: string, callback: () => Promise<T>): Promise<T> {
            const previous = queues.get(name) ?? Promise.resolve();
            const release = Promise.withResolvers<void>();
            const current = previous.then(() => release.promise);
            queues.set(name, current);
            await previous;
            try {
                return await callback();
            } finally {
                release.resolve();
                if (queues.get(name) === current) queues.delete(name);
            }
        },
    };
};

test("{§client-oauth-pkce} BrowserOAuthClient coordinates PKCE S256 login, /auth/callback exchange, returnTo safety, and cross-tab Web Locks refresh rotation", async () => {
    assert.equal(selectOAuthBearerToken({ access_token: "a.b.c", id_token: "d.e.f" }), "a.b.c");
    assert.equal(selectOAuthBearerToken({ access_token: "opaque-token", id_token: "d.e.f" }), "d.e.f");
    assert.equal(selectOAuthBearerToken({ access_token: "opaque-only" }), "opaque-only");
    assert.equal(selectOAuthBearerToken({}), null);

    for (const [raw, expected] of [
        ["/status/?view=board#top", "/status/?view=board#top"],
        ["/~/workspace1#session1", "/~/workspace1#session1"],
        ["/auth/callback?code=1", "/"],
        ["/auth/callback.js", "/"],
        ["//evil.example/path", "/"],
        ["/\\evil.example", "/"],
        ["https://evil.example/status/", "/"],
        ["", "/"],
    ] as const) {
        assert.equal(normalizeOAuthReturnTo(raw), expected);
    }

    assert.equal(
        withOAuthAccessTokenQuery("/notifications", "jwt.tok.sig", "https://plurnk.example.com"),
        "https://plurnk.example.com/notifications?access_token=jwt.tok.sig",
    );
    assert.equal(withOAuthAccessTokenQuery("/notifications", null, "https://plurnk.example.com"), "/notifications");

    const sharedLocal = createMemoryStorage();
    const tabASession = createMemoryStorage();
    const sharedLocks = createMockLocks();
    let clock = 10_000;
    let storedChallenge = "";
    let activeRefreshToken = "rt-initial";
    let refreshCalls = 0;

    const idpFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === "https://plurnk.example.com/.well-known/oauth-protected-resource") {
            return new Response(JSON.stringify({
                resource: "https://plurnk.example.com",
                authorization_servers: ["https://idp.example.com"],
                client_id: "plurnk-public",
                redirect_uri: "https://plurnk.example.com/auth/callback",
                scopes_supported: ["openid", "profile"],
            }), { status: 200 });
        }
        if (url === "https://idp.example.com/.well-known/oauth-authorization-server") {
            return new Response(JSON.stringify({
                issuer: "https://idp.example.com",
                authorization_endpoint: "https://idp.example.com/authorize",
                token_endpoint: "https://idp.example.com/token",
                code_challenge_methods_supported: ["S256"],
            }), { status: 200 });
        }
        if (url === "https://idp.example.com/token" && init?.method === "POST") {
            const params = new URLSearchParams(typeof init.body === "string" ? init.body : "");
            const grantType = params.get("grant_type");
            if (grantType === "authorization_code") {
                const verifier = params.get("code_verifier") ?? "";
                const computed = createHash("sha256").update(verifier).digest("base64url");
                if (params.get("code") !== "auth-code-1" || computed !== storedChallenge) {
                    return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
                }
                return new Response(JSON.stringify({
                    access_token: "opaque-at",
                    id_token: "hdr.initial-jwt.sig",
                    refresh_token: activeRefreshToken,
                    expires_in: 60,
                }), { status: 200 });
            }
            if (grantType === "refresh_token") {
                refreshCalls += 1;
                const presented = params.get("refresh_token");
                // One-time rotating refresh token: presenting an already-rotated token fails 400!
                if (presented !== activeRefreshToken) {
                    return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
                }
                activeRefreshToken = `rt-rotated-${refreshCalls}`;
                return new Response(JSON.stringify({
                    access_token: `hdr.refreshed-${refreshCalls}.sig`,
                    refresh_token: activeRefreshToken,
                    expires_in: 120,
                }), { status: 200 });
            }
        }
        return new Response("Not Found", { status: 404 });
    };

    const tabWeb = new BrowserOAuthClient({
        acpOrigin: "https://plurnk.example.com",
        webOrigin: "https://plurnk.example.com",
        localStorage: sharedLocal,
        sessionStorage: tabASession,
        locks: sharedLocks,
        fetch: idpFetch,
        now: () => clock,
    });
    const tabPeer = new BrowserOAuthClient({
        acpOrigin: "https://plurnk.example.com",
        webOrigin: "https://plurnk.example.com",
        localStorage: sharedLocal,
        sessionStorage: createMemoryStorage(),
        locks: sharedLocks,
        fetch: idpFetch,
        now: () => clock,
    });

    try {
        // 1. Loopback / signed-out fast path makes zero network calls.
        assert.deepEqual(await tabPeer.accessHeaders(), {});

        // 2. Cold 401 on /status/ starts PKCE S256 login preserving returnTo="/status/".
        let redirectedTo = "";
        const recovery = await tabWeb.recoverFromUnauthorized({
            returnTo: "/status/",
            navigate: (url) => { redirectedTo = url; },
        });
        assert.equal(recovery.status, "redirecting");
        const authUrl = new URL(redirectedTo);
        assert.equal(authUrl.origin + authUrl.pathname, "https://idp.example.com/authorize");
        assert.equal(authUrl.searchParams.get("client_id"), "plurnk-public");
        assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
        storedChallenge = authUrl.searchParams.get("code_challenge") ?? "";
        const state = authUrl.searchParams.get("state") ?? "";
        assert.equal(tabASession.map.has(OIDC_PKCE_STORAGE_KEY), true);

        // 3. /auth/callback exchanges code, clears sessionStorage PKCE, writes localStorage grant, and redirects to /status/.
        let replacedTo = "";
        const completed = await tabWeb.completeCallback({
            search: `?code=auth-code-1&state=${encodeURIComponent(state)}`,
            replace: (url) => { replacedTo = url; },
        });
        assert.equal(completed.ok, true);
        assert.equal(replacedTo, "/status/");
        assert.equal(tabASession.map.has(OIDC_PKCE_STORAGE_KEY), false);
        assert.equal(sharedLocal.map.has(OIDC_GRANT_STORAGE_KEY), true);

        // 4. /status/ immediately observes the same-origin grant with zero extra login!
        assert.deepEqual(await tabPeer.accessHeaders(), { Authorization: "Bearer hdr.initial-jwt.sig" });

        // 5. Advance clock past expiry: concurrent refresh across tabWeb (`/`) and tabPeer (`/status/`)
        // serializes via Web Locks so ONLY ONE refresh_token POST hits the IdP and both tabs get the rotated JWT!
        clock = 75_000;
        const [tokWeb, tokPeer] = await Promise.all([
            tabWeb.ensureValidAccessToken(),
            tabPeer.ensureValidAccessToken(),
        ]);
        assert.equal(refreshCalls, 1);
        assert.equal(tokWeb, "hdr.refreshed-1.sig");
        assert.equal(tokPeer, "hdr.refreshed-1.sig");
        assert.equal(tabPeer.readGrant()?.refreshToken, "rt-rotated-1");

        // 6. State mismatch and OAuth error handling on /auth/callback.
        const badState = await tabWeb.completeCallback({ search: "?code=abc&state=wrong" });
        assert.equal(badState.ok, false);
        const refused = await tabWeb.completeCallback({ search: "?error=access_denied&error_description=Cancelled" });
        assert.equal(refused.ok, false);
        if (!refused.ok) assert.equal(refused.message, "Cancelled");

        // 7. Caller-1 AbortSignal cancellation does not poison Caller-2 sharing the single-flight refresh,
        // 3-arg `{ signal }` lock coordinator receives signal, and hung endpoints time out within `timeoutMs`.
        let lockOptionsSeen = false;
        const threeArgLocks: OAuthLockCoordinator = {
            async request<T>(
                _name: string,
                optionsOrCallback: { readonly signal?: AbortSignal } | (() => Promise<T>),
                maybeCallback?: () => Promise<T>,
            ): Promise<T> {
                if (typeof optionsOrCallback === "function") return await optionsOrCallback();
                lockOptionsSeen = optionsOrCallback.signal instanceof AbortSignal;
                return await maybeCallback!();
            },
        };
        const isolateStore = createMemoryStorage();
        const grantGate = Promise.withResolvers<void>();
        const slowClient = new BrowserOAuthClient({
            acpOrigin: "https://plurnk.example.com",
            webOrigin: "https://plurnk.example.com",
            localStorage: isolateStore,
            locks: threeArgLocks,
            timeoutMs: 2_000,
            fetch: async () => {
                await grantGate.promise;
                return new Response(
                    JSON.stringify({ access_token: "hdr.isolated.sig", refresh_token: "rt-isolated-2", expires_in: 120 }),
                    { status: 200 },
                );
            },
        });
        slowClient.writeGrant({
            acpOrigin: "https://plurnk.example.com",
            issuer: "https://idp.example.com",
            clientId: "plurnk-public",
            tokenEndpoint: "https://idp.example.com/token",
            accessToken: "hdr.stale.sig",
            refreshToken: "rt-isolated-1",
            expiresAt: 1,
        });
        const caller1Abort = new AbortController();
        const p1 = slowClient.refreshGrant(slowClient.readGrant(), caller1Abort.signal);
        const p2 = slowClient.refreshGrant(slowClient.readGrant());
        caller1Abort.abort();
        assert.equal(await p1, null);
        grantGate.resolve();
        const r2 = await p2;
        assert.equal(r2?.accessToken, "hdr.isolated.sig");
        assert.equal(lockOptionsSeen, true);
        slowClient.close();

        const hungClient = new BrowserOAuthClient({
            acpOrigin: "https://plurnk.example.com",
            webOrigin: "https://plurnk.example.com",
            localStorage: createMemoryStorage(),
            sessionStorage: createMemoryStorage(),
            timeoutMs: 30,
            fetch: () => new Promise<Response>(() => {}),
        });
        const hungRecovery = await hungClient.recoverFromUnauthorized();
        assert.equal(hungRecovery.status, "unavailable");
        hungClient.close();
    } finally {
        tabWeb.close();
        tabPeer.close();
    }
});

test("{§mcp-server-definition} Validator.assertHttpModuleSurface enforces slug, origin-relative path, label, and glyph invariants", () => {
    const valid = Validator.assertHttpModuleSurface({
        id: "status",
        path: "/status/",
        label: "Status board",
        glyph: "◉",
    });
    assert.equal(valid.id, "status");
    assert.equal(valid.path, "/status/");
    assert.equal(Validator.assertHttpModuleSurface({ id: "ops-2", path: "/ops", label: "Ops" }).glyph, undefined);

    for (const invalid of [
        null,
        { id: "STATUS", path: "/status/", label: "Status" },
        { id: "-bad", path: "/status/", label: "Status" },
        { id: "status", path: "//evil.example/status", label: "Status" },
        { id: "status", path: "/\\evil", label: "Status" },
        { id: "status", path: "status/", label: "Status" },
        { id: "status", path: "/status/?q=1", label: "Status" },
        { id: "status", path: "/status/#frag", label: "Status" },
        { id: "status", path: "/status/", label: "" },
        { id: "status", path: "/status/", label: "Bad\nLabel" },
        { id: "status", path: "/status/", label: "Status", glyph: "" },
        { id: "status", path: "/status/", label: "Status", extra: true },
    ]) {
        assert.equal(Validator.validateHttpModuleSurface(invalid).valid, false);
        assert.throws(() => Validator.assertHttpModuleSurface(invalid));
    }
});

test("{§application-session-observation} Validator.assertServiceQuiescence enforces idle, idleSince, blocker slug, and nextWakeAt invariants", () => {
    const idleState = Validator.assertServiceQuiescence({
        idle: true,
        idleSince: "2026-11-29T18:00:00.000Z",
        blockers: [],
        nextWakeAt: "2026-11-29T19:00:00.000Z",
    });
    assert.equal(idleState.idle, true);
    assert.equal(idleState.nextWakeAt, "2026-11-29T19:00:00.000Z");

    const activeState = Validator.assertServiceQuiescence({
        idle: false,
        idleSince: null,
        blockers: ["loop:active", "mcp:resident"],
        nextWakeAt: null,
    });
    assert.equal(activeState.idle, false);
    assert.deepEqual(activeState.blockers, ["loop:active", "mcp:resident"]);

    for (const invalid of [
        null,
        { idle: true, idleSince: null, blockers: [], nextWakeAt: null },
        { idle: true, idleSince: "2026-11-29T18:00:00.000Z", blockers: ["loop:active"], nextWakeAt: null },
        { idle: false, idleSince: null, blockers: [], nextWakeAt: null },
        { idle: false, idleSince: "2026-11-29T18:00:00.000Z", blockers: ["loop:active"], nextWakeAt: null },
        { idle: true, idleSince: "not-a-timestamp", blockers: [], nextWakeAt: null },
        { idle: true, idleSince: "2026-11-29T18:00:00.000Z", blockers: [], nextWakeAt: "not-a-timestamp" },
        { idle: false, idleSince: null, blockers: ["UPPERCASE"], nextWakeAt: null },
        { idle: false, idleSince: null, blockers: ["loop:active", "loop:active"], nextWakeAt: null },
        { idle: true, idleSince: "2026-11-29T18:00:00.000Z", blockers: [], nextWakeAt: null, extra: true },
    ]) {
        assert.throws(() => Validator.assertServiceQuiescence(invalid));
    }
    assert.equal(Validator.validateServiceQuiescence({ idle: false, idleSince: null, blockers: ["UPPERCASE"], nextWakeAt: null }).valid, false);
});
