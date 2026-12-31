import assert from "node:assert/strict";
import test from "node:test";
import type { CredentialAuthority } from "./Application.ts";
import {
    admitBearerRequest,
    admitBrowserOrigin,
    buildCorsHeaders,
    isLoopbackHost,
    parseScopedRoute,
    requestOrigin,
    resolvePublicOrigin,
} from "./HttpOrigin.ts";

const makeAuthority = (
    resourceOrigin: string | null,
    scopesSupported?: readonly string[],
): CredentialAuthority => {
    const verify = async (token: string) => {
        if (token === "valid-jwt") {
            return {
                subject: "auth0|507f1f77",
                handle: "alice",
                name: "Alice Smith",
                email: "alice@example.com",
                scopes: ["openid", "profile", "email"],
                expiresAt: 9_999_999_999_999,
            };
        }
        if (token === "unscoped-jwt") {
            return {
                subject: "owner|1",
                expiresAt: 9_999_999_999_999,
            };
        }
        if (token === "files-ro-jwt") {
            return {
                subject: "collab|2",
                handle: "bob",
                scopes: ["openid", "files:read:12"],
                expiresAt: 9_999_999_999_999,
            };
        }
        if (token === "bad-cap-jwt") {
            return {
                subject: "collab|3",
                scopes: ["openid", "files:read:0"],
                expiresAt: 9_999_999_999_999,
            };
        }
        if (token === "symbolic-ws-jwt") {
            return {
                subject: "collab|4",
                handle: "carol",
                name: "Carol Danvers",
                picture: "https://example.com/carol.png",
                locale: "en-US",
                zoneinfo: "America/New_York",
                scopes: ["openid", "files:read:workspace-alpha", "actor:workspace-alpha"],
                expiresAt: 9_999_999_999_999,
            };
        }
        if (token === "acp-jwt") {
            return {
                subject: "owner|2",
                scopes: ["openid", "acp"],
                expiresAt: 9_999_999_999_999,
            };
        }
        if (token === "delegate-jwt") {
            return {
                subject: "plurnkbot",
                scopes: ["openid"],
                expiresAt: 9_999_999_999_999,
                canDelegateActor: true,
            };
        }
        return null;
    };
    return {
        verify,
        publish: () => {},
        face: () =>
            resourceOrigin === null
                ? null
                : {
                      issuer: () => resourceOrigin,
                      ...(scopesSupported === undefined ? {} : { scopesSupported }),
                      verify,
                  },
    };
};

test("{§credential-authority} {§http-host} admitBearerRequest admits unconfigured authorities and verifies header, WebSocket subprotocol, and query tokens when active", async () => {
    const unconfigured = makeAuthority(null);
    assert.deepEqual(await admitBearerRequest(unconfigured, { headers: {} }), {
        ok: true,
        subject: null,
    });

    const active = makeAuthority("https://plurnk.example.com");

    const missing = await admitBearerRequest(active, { headers: {} }, { domain: "acp:http", codePrefix: "acp/http" });
    assert.equal(missing.ok, false);
    if (!missing.ok) {
        assert.equal(
            missing.challenge,
            'Bearer realm="plurnk", resource_metadata="https://plurnk.example.com/.well-known/oauth-protected-resource"',
        );
        assert.equal(missing.problem.status, 401);
        assert.equal(missing.problem.code, "acp/http/bearer-token-required");
    }

    const invalid = await admitBearerRequest(
        active,
        { headers: { authorization: "Bearer expired-jwt" } },
        { domain: "acp:http", codePrefix: "acp/http" },
    );
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
        assert.match(invalid.challenge, /error="invalid_token"/u);
        assert.equal(invalid.problem.status, 401);
        assert.equal(invalid.problem.code, "acp/http/bearer-token-invalid");
    }

    assert.deepEqual(
        await admitBearerRequest(active, { headers: { authorization: "Bearer valid-jwt" } }),
        {
            ok: true,
            subject: "auth0|507f1f77",
            handle: "alice",
            name: "Alice Smith",
            scopes: ["openid", "profile", "email"],
            expiresAt: 9_999_999_999_999,
        },
    );
    assert.deepEqual(
        await admitBearerRequest(active, { headers: { authorization: "Bearer unscoped-jwt" } }),
        { ok: true, subject: "owner|1", expiresAt: 9_999_999_999_999 },
    );
    assert.deepEqual(
        await admitBearerRequest(
            active,
            { headers: { "sec-websocket-protocol": "acp, bearer.valid-jwt" }, url: "/acp" },
            { allowQueryToken: true },
        ),
        {
            ok: true,
            subject: "auth0|507f1f77",
            handle: "alice",
            name: "Alice Smith",
            scopes: ["openid", "profile", "email"],
            expiresAt: 9_999_999_999_999,
        },
    );
    assert.deepEqual(
        await admitBearerRequest(
            active,
            { headers: {}, url: "/acp?access_token=valid-jwt" },
            { allowQueryToken: true },
        ),
        {
            ok: true,
            subject: "auth0|507f1f77",
            handle: "alice",
            name: "Alice Smith",
            scopes: ["openid", "profile", "email"],
            expiresAt: 9_999_999_999_999,
        },
    );
    assert.deepEqual(
        await admitBearerRequest(active, { headers: { authorization: "Bearer delegate-jwt" } }),
        { ok: true, subject: "plurnkbot", scopes: ["openid"], canDelegateActor: true, expiresAt: 9_999_999_999_999 },
    );

    // Narrowed scopes are forwarded; malformed capability scopes refuse 403 even when capability scopes are unset.
    assert.deepEqual(
        await admitBearerRequest(active, { headers: { authorization: "Bearer files-ro-jwt" } }),
        { ok: true, subject: "collab|2", handle: "bob", scopes: ["openid", "files:read:12"], expiresAt: 9_999_999_999_999 },
    );
    assert.deepEqual(
        await admitBearerRequest(active, { headers: { authorization: "Bearer symbolic-ws-jwt" } }),
        {
            ok: true,
            subject: "collab|4",
            handle: "carol",
            name: "Carol Danvers",
            picture: "https://example.com/carol.png",
            locale: "en-US",
            zoneinfo: "America/New_York",
            scopes: ["openid", "files:read:workspace-alpha", "actor:workspace-alpha"],
            expiresAt: 9_999_999_999_999,
        },
    );
    const malformed = await admitBearerRequest(
        active,
        { headers: { authorization: "Bearer bad-cap-jwt" } },
        { domain: "acp:http", codePrefix: "acp/http" },
    );
    assert.equal(malformed.ok, false);
    if (!malformed.ok) {
        assert.equal(malformed.problem.status, 403);
        assert.equal(malformed.problem.code, "acp/http/capability-scope-malformed");
        assert.equal(malformed.problem.stage, "authorization");
        assert.equal(malformed.problem.retryable, false);
        assert.match(malformed.challenge, /error="insufficient_scope"/u);
        assert.match(malformed.challenge, /scope="acp files:read files:write"/u);
    }

    // Malformed scope containing CRLF / control chars must be sanitized in WWW-Authenticate so setHeader never throws ERR_INVALID_CHAR.
    const crlfAuthority: CredentialAuthority = {
        verify: async () => ({ subject: "evil|1", scopes: ["files:read:bad\r\nX-Injected: 1\u2028"] }),
        publish: () => {},
        face: () => ({
            issuer: () => "https://plurnk.example.com",
            verify: async () => null,
        }),
    };
    const crlfRefusal = await admitBearerRequest(
        crlfAuthority,
        { headers: { authorization: "Bearer crlf-jwt" } },
        { domain: "acp:http", codePrefix: "acp/http" },
    );
    assert.equal(crlfRefusal.ok, false);
    if (!crlfRefusal.ok) {
        assert.equal(crlfRefusal.problem.status, 403);
        assert.equal(crlfRefusal.problem.code, "acp/http/capability-scope-malformed");
        assert.match(crlfRefusal.challenge, /^[\x20-\x7e]+$/u);
    }

    // Required scope shortfall refuses 403 insufficient_scope.
    const shortfall = await admitBearerRequest(
        active,
        { headers: { authorization: "Bearer files-ro-jwt" } },
        { domain: "acp:http", codePrefix: "acp/http", requiredScopes: ["files:write:12"] },
    );
    assert.equal(shortfall.ok, false);
    if (!shortfall.ok) {
        assert.equal(shortfall.problem.status, 403);
        assert.equal(shortfall.problem.code, "acp/http/insufficient-scope");
        assert.equal(shortfall.problem.stage, "authorization");
        assert.equal(shortfall.problem.retryable, false);
        assert.match(shortfall.challenge, /error="insufficient_scope"/u);
        assert.match(shortfall.challenge, /scope="files:write:12"/u);
    }

    // When face advertises capability scopes, tokens without a recognized capability scope fail closed with 403.
    const scopedActive = makeAuthority("https://plurnk.example.com", ["openid", "acp", "files:read"]);
    for (const token of ["unscoped-jwt", "valid-jwt", "delegate-jwt"]) {
        const failClosed = await admitBearerRequest(
            scopedActive,
            { headers: { authorization: `Bearer ${token}` } },
            { domain: "acp:http", codePrefix: "acp/http" },
        );
        assert.equal(failClosed.ok, false);
        if (!failClosed.ok) {
            assert.equal(failClosed.problem.status, 403);
            assert.equal(failClosed.problem.code, "acp/http/capability-scope-missing");
            assert.equal(failClosed.problem.stage, "authorization");
            assert.equal(failClosed.problem.retryable, false);
            assert.match(failClosed.problem.detail, /no recognized capability scope/u);
            assert.match(failClosed.challenge, /error="insufficient_scope", scope="acp files:read"/u);
        }
    }
    assert.deepEqual(
        await admitBearerRequest(scopedActive, { headers: { authorization: "Bearer acp-jwt" } }),
        { ok: true, subject: "owner|2", scopes: ["openid", "acp"], expiresAt: 9_999_999_999_999 },
    );

    // Monotonic Plurnk-Assume-Scope / assume_scope attenuation on unconfigured loopback and active OIDC.
    assert.deepEqual(
        await admitBearerRequest(unconfigured, {
            headers: { "Plurnk-Assume-Scope": "files:read:12" },
        }),
        { ok: true, subject: null, scopes: ["files:read:12"] },
    );
    assert.deepEqual(
        await admitBearerRequest(
            unconfigured,
            { headers: {}, url: "/notifications?assume_scope=files%3Awrite%3Aalpha" },
            { allowQueryToken: true },
        ),
        { ok: true, subject: null, scopes: ["files:write:alpha"] },
    );
    // Query assume_scope is ignored when allowQueryToken is false/omitted.
    assert.deepEqual(
        await admitBearerRequest(unconfigured, {
            headers: {},
            url: "/quiescence?assume_scope=files%3Aread%3A12",
        }),
        { ok: true, subject: null },
    );
    const loopbackShortfall = await admitBearerRequest(
        unconfigured,
        { headers: { "plurnk-assume-scope": "files:read:12" } },
        { domain: "daemon:quiescence", codePrefix: "daemon/quiescence", requiredScopes: ["acp"] },
    );
    assert.equal(loopbackShortfall.ok, false);
    if (!loopbackShortfall.ok) {
        assert.equal(loopbackShortfall.problem.status, 403);
        assert.equal(loopbackShortfall.problem.code, "daemon/quiescence/insufficient-scope");
        assert.equal(loopbackShortfall.challenge, "");
    }
    const loopbackMalformedAssume = await admitBearerRequest(
        unconfigured,
        { headers: { "plurnk-assume-scope": "openid" } },
        { domain: "acp:http", codePrefix: "acp/http" },
    );
    assert.equal(loopbackMalformedAssume.ok, false);
    if (!loopbackMalformedAssume.ok) {
        assert.equal(loopbackMalformedAssume.problem.status, 403);
        assert.equal(loopbackMalformedAssume.problem.code, "acp/http/capability-scope-malformed");
        assert.equal(loopbackMalformedAssume.challenge, "");
    }

    // Active OIDC attenuation narrows scopes, clears canDelegateActor below global acp, and refuses escalation.
    assert.deepEqual(
        await admitBearerRequest(scopedActive, {
            headers: { authorization: "Bearer acp-jwt", "Plurnk-Assume-Scope": "files:write:alpha" },
        }),
        { ok: true, subject: "owner|2", scopes: ["files:write:alpha"], expiresAt: 9_999_999_999_999 },
    );
    assert.deepEqual(
        await admitBearerRequest(active, {
            headers: { authorization: "Bearer delegate-jwt", "Plurnk-Assume-Scope": "acp:alpha" },
        }),
        { ok: true, subject: "plurnkbot", scopes: ["acp:alpha"], expiresAt: 9_999_999_999_999 },
    );
    const escalated = await admitBearerRequest(
        active,
        { headers: { authorization: "Bearer files-ro-jwt", "Plurnk-Assume-Scope": "files:write:12" } },
        { domain: "acp:http", codePrefix: "acp/http" },
    );
    assert.equal(escalated.ok, false);
    if (!escalated.ok) {
        assert.equal(escalated.problem.status, 403);
        assert.equal(escalated.problem.code, "acp/http/capability-attenuation-exceeded");
        assert.match(escalated.challenge, /scope="files:write:12"/u);
    }
    const malformedAssume = await admitBearerRequest(
        active,
        { headers: { authorization: "Bearer acp-jwt", "Plurnk-Assume-Scope": "openid" } },
        { domain: "acp:http", codePrefix: "acp/http" },
    );
    assert.equal(malformedAssume.ok, false);
    if (!malformedAssume.ok) {
        assert.equal(malformedAssume.problem.status, 403);
        assert.equal(malformedAssume.problem.code, "acp/http/capability-scope-malformed");
    }
});
test("{§http-host} admitBrowserOrigin blocks cross-site CSRF, cross-site WebSockets, and loopback DNS rebinding while admitting CLI, same-origin, proxied, and CORS-allowed callers", () => {
    const loopback = { host: "127.0.0.1", port: 1066 };

    // CLI / non-browser callers have neither Origin nor Sec-Fetch-* and pass through.
    assert.deepEqual(admitBrowserOrigin({ headers: { host: "127.0.0.1:1066" } }, { allowOrigin: "", listener: loopback }), { ok: true });

    // Localhost / 127.0.0.1 same-origin browser requests pass.
    assert.deepEqual(
        admitBrowserOrigin(
            { headers: { host: "localhost:1066", origin: "http://localhost:1066", "sec-fetch-site": "same-origin" } },
            { allowOrigin: "", listener: loopback },
        ),
        { ok: true },
    );

    // Reverse-proxied same-origin browser requests (carrying X-Forwarded-Proto/For) pass.
    assert.deepEqual(
        admitBrowserOrigin(
            {
                headers: {
                    host: "plurnk.example.com",
                    origin: "https://plurnk.example.com",
                    "sec-fetch-site": "same-origin",
                    "x-forwarded-proto": "https",
                },
            },
            { allowOrigin: "", listener: loopback },
        ),
        { ok: true },
    );

    // Cross-site browser drive-by (CVE-2025-49596 class) is rejected 403.
    const crossSite = admitBrowserOrigin(
        { headers: { host: "127.0.0.1:1066", origin: "https://evil.example", "sec-fetch-site": "cross-site" } },
        { allowOrigin: "", listener: loopback, domain: "acp:http", codePrefix: "acp/http" },
    );
    assert.equal(crossSite.ok, false);
    if (!crossSite.ok) assert.equal(crossSite.problem.code, "acp/http/cross-origin-forbidden");

    // DNS-rebinding browser attack (evil.example:1066 directly to 127.0.0.1:1066 with no proxy headers) is rejected 403.
    const dnsRebind = admitBrowserOrigin(
        { headers: { host: "evil.example:1066", origin: "http://evil.example:1066", "sec-fetch-site": "same-origin" } },
        { allowOrigin: "", listener: loopback, domain: "acp:http", codePrefix: "acp/http" },
    );
    assert.equal(dnsRebind.ok, false);
    if (!dnsRebind.ok) assert.equal(dnsRebind.problem.code, "acp/http/host-not-allowed");

    // Unix domain socket listeners (`port === 0`) cannot be DNS-rebound by browsers directly, so same-origin Host===Origin passes while cross-origin still fails.
    const unixListener = { host: "127.0.0.1", port: 0 };
    assert.deepEqual(
        admitBrowserOrigin(
            { headers: { host: "tenant.example.com", origin: "https://tenant.example.com", "sec-fetch-site": "same-origin" } },
            { allowOrigin: "", listener: unixListener },
        ),
        { ok: true },
    );
    assert.equal(
        admitBrowserOrigin(
            { headers: { host: "tenant.example.com", origin: "https://evil.example", "sec-fetch-site": "cross-site" } },
            { allowOrigin: "", listener: unixListener },
        ).ok,
        false,
    );
    assert.equal(resolvePublicOrigin({ headers: { host: "tenant.example.com" } }, unixListener), "http://tenant.example.com");
    assert.equal(requestOrigin({ headers: {} }, unixListener), "http://localhost");

    // Explicit allowOrigin admits matching cross-origin PLURNK_ACP_URL web host and rejects others.
    assert.deepEqual(
        admitBrowserOrigin(
            { headers: { host: "127.0.0.1:1066", origin: "http://127.0.0.1:5173", "sec-fetch-site": "same-site" } },
            { allowOrigin: "http://127.0.0.1:5173", listener: loopback },
        ),
        { ok: true },
    );
    assert.equal(
        admitBrowserOrigin(
            { headers: { host: "127.0.0.1:1066", origin: "https://evil.example", "sec-fetch-site": "cross-site" } },
            { allowOrigin: "http://127.0.0.1:5173", listener: loopback },
        ).ok,
        false,
    );
});

test("{§http-admission} isLoopbackHost, resolvePublicOrigin, buildCorsHeaders, and parseScopedRoute handle proxies, CORS, and scoped paths", () => {
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("::ffff:127.0.0.1"), true);
    assert.equal(isLoopbackHost("example.com"), false);
    assert.equal(isLoopbackHost(undefined), false);

    const loopback = { host: "127.0.0.1", port: 1066 };
    assert.equal(requestOrigin({ headers: {} }, { host: "::1", port: 1066 }), "http://[::1]:1066");
    assert.equal(resolvePublicOrigin(undefined, { host: "0.0.0.0", port: 1066 }), "http://127.0.0.1:1066");
    assert.equal(
        resolvePublicOrigin(
            {
                headers: {
                    host: "127.0.0.1:1066",
                    "x-forwarded-proto": "https",
                    "x-forwarded-host": "plurnk.example.com",
                },
            },
            loopback,
        ),
        "https://plurnk.example.com",
    );
    assert.equal(
        resolvePublicOrigin(
            { headers: { host: "local.dev" } },
            loopback,
        ),
        "http://local.dev:1066",
    );
    assert.equal(
        resolvePublicOrigin(
            { headers: { host: "127.0.0.1:1066" } },
            loopback,
            makeAuthority("https://configured.example.com"),
        ),
        "https://configured.example.com",
    );

    assert.deepEqual(
        buildCorsHeaders("", { methods: "GET", allowHeaders: "authorization" }),
        {},
    );
    assert.deepEqual(
        buildCorsHeaders("https://app.example", {
            methods: "GET, POST",
            allowHeaders: "*",
            exposeHeaders: "Mcp-Session-Id",
            requestHeaders: "authorization, mcp-param-foo",
        }),
        {
            "access-control-allow-origin": "https://app.example",
            "access-control-allow-methods": "GET, POST",
            "access-control-allow-headers": "authorization, mcp-param-foo",
            "access-control-expose-headers": "Mcp-Session-Id",
        },
    );

    assert.deepEqual(
        parseScopedRoute("/mcp", { mount: "/mcp", domain: "mcp:http", codePrefix: "mcp/http" }),
        { ok: true },
    );
    assert.deepEqual(
        parseScopedRoute("/mcp/ws%201/main/", { mount: "/mcp", domain: "mcp:http", codePrefix: "mcp/http" }),
        { ok: true, workspaceSegment: "ws 1", sessionSegment: "main" },
    );
    assert.equal(
        parseScopedRoute("/other", { mount: "/mcp", domain: "mcp:http" }).ok,
        false,
    );
    assert.equal(
        parseScopedRoute("/mcp/a/b/c", { mount: "/mcp", domain: "mcp:http" }).ok,
        false,
    );
    assert.equal(
        parseScopedRoute("/mcp/%E0%A4%A", { mount: "/mcp", domain: "mcp:http" }).ok,
        false,
    );
    assert.equal(
        parseScopedRoute("/notifications/%20", {
            mount: "/notifications",
            domain: "daemon:notifications",
            emptySegmentDetail: "Empty segment.",
        }).ok,
        false,
    );
});
