import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { BrowserOAuthClient, OIDC_GRANT_STORAGE_KEY, OIDC_PKCE_STORAGE_KEY } from "@plurnk/plurnk-client-kit";
import daemonModuleEntry from "./daemon-module.ts";
import { bootAuthModule, FLOOR, startMockOidcProvider } from "../test/harness.ts";
import { Module, WorkloadIdentityModule } from "./index.ts";

test("[{§auth-oauth}] unconfigured PLURNK_AUTH_ISSUER claims zero mounts, publishes no face, and mounts no HTTP routes", async (t) => {
    const hosted = await bootAuthModule();
    t.after(() => hosted.close());

    assert.deepEqual(hosted.module.mounts, []);
    assert.equal(hosted.credentials.face(), null);
    assert.equal(await hosted.credentials.verify("any-token"), null);

    const res = await fetch(`${hosted.base}/.well-known/oauth-protected-resource`);
    assert.equal(res.status, 404);

    const prevEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(FLOOR)) {
        prevEnv[k] = process.env[k];
        process.env[k] = v;
    }
    try {
        const [identityMod, httpMod] = daemonModuleEntry();
        assert.ok(identityMod instanceof WorkloadIdentityModule);
        assert.ok(httpMod instanceof Module);
        assert.deepEqual(identityMod.mounts, []);
        assert.deepEqual(httpMod.mounts, []);
    } finally {
        for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
});

test("[{§auth-oauth}] {§auth-configuration} RFC 9728 protected-resource metadata reflects resource origin, X-Forwarded headers on loopback, CORS, and callback hints", async (t) => {
    const idp = await startMockOidcProvider("/realms/plurnk");
    t.after(() => idp.close());

    const hosted = await bootAuthModule({
        PLURNK_AUTH_ISSUER: idp.issuer,
        PLURNK_AUTH_CLIENT_ID: "plurnk-web-client",
        PLURNK_AUTH_ALLOW_ORIGIN: "https://app.example.com",
    });
    t.after(() => hosted.close());

    assert.deepEqual(hosted.module.mounts, [
        "/.well-known/oauth-protected-resource",
        "/auth/client-metadata.json",
        "/auth/callback.js",
        "/auth/callback",
    ]);
    assert.equal(hosted.credentials.face()?.issuer(), hosted.base);
    assert.equal(
        hosted.credentials.face()?.issuer({
            headers: {
                "x-forwarded-proto": "https",
                "x-forwarded-host": "plurnk.example.com",
            },
        }),
        "https://plurnk.example.com",
    );

    const getRes = await fetch(`${hosted.base}/.well-known/oauth-protected-resource`, {
        headers: {
            "x-forwarded-proto": "https",
            "x-forwarded-host": "plurnk.example.com",
        },
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("access-control-allow-origin"), "https://app.example.com");
    assert.equal(getRes.headers.get("cache-control"), "no-store");
    assert.deepEqual(await getRes.json(), {
        resource: "https://plurnk.example.com",
        authorization_servers: [idp.issuer],
        scopes_supported: ["openid", "profile", "email"],
        bearer_methods_supported: ["header"],
        resource_name: "Plurnk",
        client_id: "plurnk-web-client",
        redirect_uri: "https://plurnk.example.com/auth/callback",
    });

    const headRes = await fetch(`${hosted.base}/.well-known/oauth-protected-resource`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), "");

    const optRes = await fetch(`${hosted.base}/.well-known/oauth-protected-resource`, { method: "OPTIONS" });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), "https://app.example.com");

    const postRes = await fetch(`${hosted.base}/.well-known/oauth-protected-resource`, { method: "POST" });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get("allow"), "GET, HEAD, OPTIONS");

    const subPathRes = await fetch(`${hosted.base}/.well-known/oauth-protected-resource/extra`);
    assert.equal(subPathRes.status, 404);

    // IETF Client ID Metadata Document (CIMD) on /auth/client-metadata.json:
    const cimdRes = await fetch(`${hosted.base}/auth/client-metadata.json`, {
        headers: {
            "x-forwarded-proto": "https",
            "x-forwarded-host": "plurnk.example.com",
        },
    });
    assert.equal(cimdRes.status, 200);
    assert.equal(cimdRes.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(cimdRes.headers.get("cache-control"), "no-store");
    assert.equal(cimdRes.headers.get("access-control-allow-origin"), "https://app.example.com");
    assert.deepEqual(await cimdRes.json(), {
        client_id: "https://plurnk.example.com/auth/client-metadata.json",
        client_name: "Plurnk",
        redirect_uris: ["https://plurnk.example.com/auth/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
    });
    const cimdHead = await fetch(`${hosted.base}/auth/client-metadata.json`, { method: "HEAD" });
    assert.equal(cimdHead.status, 200);
    assert.equal(await cimdHead.text(), "");
    const cimdOpt = await fetch(`${hosted.base}/auth/client-metadata.json`, { method: "OPTIONS" });
    assert.equal(cimdOpt.status, 204);
    assert.equal(cimdOpt.headers.get("access-control-allow-origin"), "https://app.example.com");
    const cimdPost = await fetch(`${hosted.base}/auth/client-metadata.json`, { method: "POST" });
    assert.equal(cimdPost.status, 405);
    assert.equal(cimdPost.headers.get("allow"), "GET, HEAD, OPTIONS");
    assert.equal((await fetch(`${hosted.base}/auth/client-metadata.json/extra`)).status, 404);

    // Explicit PLURNK_AUTH_CALLBACK and empty PLURNK_AUTH_ALLOW_ORIGIN:
    const customCallback = await bootAuthModule({
        PLURNK_AUTH_ISSUER: idp.issuer,
        PLURNK_AUTH_CALLBACK: "https://frontend.example.com/oauth/cb",
        PLURNK_AUTH_ALLOW_ORIGIN: "",
    });
    t.after(() => customCallback.close());

    assert.deepEqual(customCallback.module.mounts, [
        "/.well-known/oauth-protected-resource",
        "/auth/client-metadata.json",
    ]);
    assert.equal((await fetch(`${customCallback.base}/auth/callback`)).status, 404);

    const customCimdRes = await fetch(`${customCallback.base}/auth/client-metadata.json`);
    assert.equal(customCimdRes.status, 200);
    assert.equal(customCimdRes.headers.get("access-control-allow-origin"), null);
    assert.deepEqual(await customCimdRes.json(), {
        client_id: `${customCallback.base}/auth/client-metadata.json`,
        client_name: "Plurnk",
        redirect_uris: ["https://frontend.example.com/oauth/cb"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
    });

    const cbRes = await fetch(`${customCallback.base}/.well-known/oauth-protected-resource`);
    assert.equal(cbRes.status, 200);
    assert.equal(cbRes.headers.get("access-control-allow-origin"), null);
    const cbJson = await cbRes.json() as { redirect_uri: string; client_id?: string };
    assert.equal(cbJson.redirect_uri, "https://frontend.example.com/oauth/cb");
    assert.equal(cbJson.client_id, undefined);

    customCallback.module.stop();
    const stoppingRes = await fetch(`${customCallback.base}/.well-known/oauth-protected-resource`);
    assert.equal(stoppingRes.status, 503);
});

test("[{§auth-oauth}] {§auth-configuration} OidcVerifier verifies ES256 JWKS tokens, audience, expiry, PLURNK_AUTH_USERS sub/email_verified matrix, RFC 8414 fallback, and recovery", async (t) => {
    const idp = await startMockOidcProvider("/realms/plurnk");
    t.after(() => idp.close());

    const hosted = await bootAuthModule({
        PLURNK_AUTH_ISSUER: idp.issuer,
        PLURNK_AUTH_CLIENT_ID: "plurnk-cli",
        PLURNK_AUTH_USERS: "sub-allowed,Alice@Example.com",
    });
    t.after(() => hosted.close());

    // 1. Transient discovery failure self-heals on next request.
    idp.setDiscoveryMode("broken");
    const validSubToken = await idp.sign({
        sub: "sub-allowed",
        aud: "plurnk-cli",
        scope: "openid profile",
    });
    assert.equal(await hosted.credentials.verify(validSubToken), null);

    // 2. Fallback to RFC 8414 authorization server metadata succeeds and verifies.
    idp.setDiscoveryMode("rfc8414");
    const verifiedSub = await hosted.credentials.verify(validSubToken);
    assert.ok(verifiedSub !== null);
    assert.equal(verifiedSub.subject, "sub-allowed");
    assert.deepEqual(verifiedSub.scopes, ["openid", "profile"]);
    assert.equal(typeof verifiedSub.expiresAt, "number");

    // 3. Verified email (`email_verified: true`) matches case-insensitively and derives fallback handle from verified email local-part while preserving sub.
    const verifiedEmailToken = await idp.sign({
        sub: "google-uid-999",
        aud: "plurnk-cli",
        email: "alice@example.com",
        email_verified: true,
        scp: ["openid", "email"],
    });
    const verifiedEmail = await hosted.credentials.verify(verifiedEmailToken);
    assert.ok(verifiedEmail !== null);
    assert.equal(verifiedEmail.subject, "google-uid-999");
    assert.equal(verifiedEmail.email, "alice@example.com");
    assert.equal(verifiedEmail.handle, "alice");
    assert.equal(verifiedEmail.name, undefined);
    assert.deepEqual(verifiedEmail.scopes, ["openid", "email"]);

    // 3a-bis. Both `scope` string and `scp` array present on one JWT merge symmetrically without dropping either.
    const bothScopesToken = await idp.sign({
        sub: "sub-allowed",
        aud: "plurnk-cli",
        scope: "openid files:read:12",
        scp: ["files:read:12", "files:write:15"],
    });
    const verifiedBothScopes = await hosted.credentials.verify(bothScopesToken);
    assert.ok(verifiedBothScopes !== null);
    assert.deepEqual(verifiedBothScopes.scopes, ["openid", "files:read:12", "files:write:15"]);
    // 3b. OIDC profile & SCIM claims (`preferred_username`, `name`, `picture`, `locale`, `zoneinfo`) project cleanly while sanitizing/omitting invalid values.
    const profileToken = await idp.sign({
        sub: "sub-allowed",
        aud: "plurnk-cli",
        preferred_username: "alice_dev",
        name: "Alice Smith",
        picture: "https://avatars.example.com/alice.png",
        locale: "  en-US  ",
        zoneinfo: "America/New_York",
    });
    const verifiedProfile = await hosted.credentials.verify(profileToken);
    assert.ok(verifiedProfile !== null);
    assert.equal(verifiedProfile.subject, "sub-allowed");
    assert.equal(verifiedProfile.handle, "alice_dev");
    assert.equal(verifiedProfile.name, "Alice Smith");
    assert.equal(verifiedProfile.picture, "https://avatars.example.com/alice.png");
    assert.equal(verifiedProfile.locale, "en-US");
    assert.equal(verifiedProfile.zoneinfo, "America/New_York");

    const invalidScimClaimsToken = await idp.sign({
        sub: "sub-allowed",
        aud: "plurnk-cli",
        picture: "javascript:alert(1)",
        locale: "not a valid locale!!!",
        zoneinfo: "Mars/Olympus_Mons",
    });
    const verifiedInvalidScim = await hosted.credentials.verify(invalidScimClaimsToken);
    assert.ok(verifiedInvalidScim !== null);
    assert.equal(verifiedInvalidScim.subject, "sub-allowed");
    assert.equal(verifiedInvalidScim.picture, undefined);
    assert.equal(verifiedInvalidScim.locale, undefined);
    assert.equal(verifiedInvalidScim.zoneinfo, undefined);

    const underscoreLocaleToken = await idp.sign({
        sub: "sub-allowed",
        aud: "plurnk-cli",
        picture: "/avatars/alice-local.png",
        locale: "en_US",
        zoneinfo: "UTC",
    });
    const verifiedUnderscoreLocale = await hosted.credentials.verify(underscoreLocaleToken);
    assert.ok(verifiedUnderscoreLocale !== null);
    assert.equal(verifiedUnderscoreLocale.picture, "/avatars/alice-local.png");
    assert.equal(verifiedUnderscoreLocale.locale, "en_US");
    assert.equal(verifiedUnderscoreLocale.zoneinfo, "UTC");

    const unverifiedHandleToken = await idp.sign({
        sub: "sub-allowed",
        aud: "plurnk-cli",
        email: "unverified-handle@example.com",
        email_verified: false,
    });
    const verifiedNoHandle = await hosted.credentials.verify(unverifiedHandleToken);
    assert.ok(verifiedNoHandle !== null);
    assert.equal(verifiedNoHandle.subject, "sub-allowed");
    assert.equal(verifiedNoHandle.handle, undefined);

    // 4. Unverified email (`email_verified: false` or omitted) is rejected even when email string matches!
    const unverifiedEmailToken = await idp.sign({
        sub: "google-uid-attacker",
        aud: "plurnk-cli",
        email: "alice@example.com",
        email_verified: false,
    });
    assert.equal(await hosted.credentials.verify(unverifiedEmailToken), null);

    // 5. Unauthorized user is rejected.
    const strangerToken = await idp.sign({
        sub: "bob-uid",
        aud: "plurnk-cli",
        email: "bob@example.com",
        email_verified: true,
    });
    assert.equal(await hosted.credentials.verify(strangerToken), null);

    // 6. Audience mismatch, issuer mismatch, wrong signature, expired token, missing exp, and blank token all reject.
    const wrongAud = await idp.sign({ sub: "sub-allowed", aud: "other-app" });
    assert.equal(await hosted.credentials.verify(wrongAud), null);

    const wrongIss = await idp.sign({ sub: "sub-allowed", aud: "plurnk-cli" }, { issuer: "https://evil.example.com" });
    assert.equal(await hosted.credentials.verify(wrongIss), null);

    const wrongKey = await idp.sign({ sub: "sub-allowed", aud: "plurnk-cli" }, { useWrongKey: true });
    assert.equal(await hosted.credentials.verify(wrongKey), null);

    const expired = await idp.sign({ sub: "sub-allowed", aud: "plurnk-cli" }, { expiresInSec: -60 });
    assert.equal(await hosted.credentials.verify(expired), null);

    const noExp = await idp.sign({ sub: "sub-allowed", aud: "plurnk-cli" }, { omitExp: true });
    assert.equal(await hosted.credentials.verify(noExp), null);

    assert.equal(await hosted.credentials.verify("   "), null);

    // 7. Discovery rejects mismatched metadata issuer and non-HTTPS non-loopback jwks_uri.
    const mismatchHosted = await bootAuthModule({ PLURNK_AUTH_ISSUER: idp.issuer });
    t.after(() => mismatchHosted.close());
    idp.setDiscoveryMode("mismatch-issuer");
    const unrestrictedToken = await idp.sign({ sub: "anyone" });
    assert.equal(await mismatchHosted.credentials.verify(unrestrictedToken), null);

    idp.setDiscoveryMode("insecure-jwks");
    assert.equal(await mismatchHosted.credentials.verify(unrestrictedToken), null);

    idp.setDiscoveryMode("oidc");
    const admittedAnyUser = await mismatchHosted.credentials.verify(unrestrictedToken);
    assert.equal(admittedAnyUser?.subject, "anyone");
});

test("[{§auth-oauth}] {§auth-configuration} PLURNK_AUTH_DELEGATES grants canDelegateActor only to admitted delegate subjects", async (t) => {
    const idp = await startMockOidcProvider("/realms/plurnk");
    t.after(() => idp.close());

    const hosted = await bootAuthModule({
        PLURNK_AUTH_ISSUER: idp.issuer,
        PLURNK_AUTH_CLIENT_ID: "plurnk-cli",
        PLURNK_AUTH_USERS: "plurnkbot-bridge,alice",
        PLURNK_AUTH_DELEGATES: "plurnkbot-bridge,unadmitted-bridge",
    });
    t.after(() => hosted.close());

    const bridgeToken = await idp.sign({ sub: "plurnkbot-bridge", aud: "plurnk-cli" });
    const bridgeClaims = await hosted.credentials.verify(bridgeToken);
    assert.ok(bridgeClaims !== null);
    assert.equal(bridgeClaims.subject, "plurnkbot-bridge");
    assert.equal(bridgeClaims.canDelegateActor, true);

    const userToken = await idp.sign({ sub: "alice", aud: "plurnk-cli" });
    const userClaims = await hosted.credentials.verify(userToken);
    assert.ok(userClaims !== null);
    assert.equal(userClaims.subject, "alice");
    assert.equal(userClaims.canDelegateActor, undefined);

    // Listing a subject in PLURNK_AUTH_DELEGATES never bypasses PLURNK_AUTH_USERS admission.
    const unadmittedToken = await idp.sign({ sub: "unadmitted-bridge", aud: "plurnk-cli" });
    assert.equal(await hosted.credentials.verify(unadmittedToken), null);
});

test("[{§auth-oauth}] {§client-oauth-pkce} /auth/callback and /auth/callback.js serve strict-CSP PKCE completion interoperable with BrowserOAuthClient", async (t) => {
    const idpOrigin = "https://idp.example.com";
    const tokenOrigin = "https://tokens.idp.example.com";
    let expectedChallenge = "";

    const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === `${idpOrigin}/.well-known/oauth-authorization-server`) {
            return new Response(JSON.stringify({
                issuer: idpOrigin,
                authorization_endpoint: `${idpOrigin}/authorize`,
                token_endpoint: `${tokenOrigin}/oauth/token`,
                code_challenge_methods_supported: ["S256"],
            }), { status: 200 });
        }
        if (url === `${tokenOrigin}/oauth/token` && init?.method === "POST") {
            const params = new URLSearchParams(typeof init.body === "string" ? init.body : "");
            const verifier = params.get("code_verifier") ?? "";
            const challenge = createHash("sha256").update(verifier).digest("base64url");
            if (params.get("code") !== "pkce-code-77" || challenge !== expectedChallenge) {
                return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
            }
            return new Response(JSON.stringify({
                access_token: "hdr.callback-jwt.sig",
                refresh_token: "rt-callback-1",
                expires_in: 300,
            }), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
    };

    const hosted = await bootAuthModule({
        PLURNK_AUTH_ISSUER: idpOrigin,
        PLURNK_AUTH_CLIENT_ID: "plurnk-web-test",
    }, { fetch: mockFetch });
    t.after(() => hosted.close());

    const htmlRes = await fetch(`${hosted.base}/auth/callback?code=pkce-code-77&state=st`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(htmlRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(htmlRes.headers.get("x-frame-options"), "DENY");
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self'/u);
    assert.ok(csp.includes(`connect-src 'self' ${idpOrigin} ${tokenOrigin}`), `expected both issuer and token origins in CSP: ${csp}`);
    const html = await htmlRes.text();
    assert.match(html, /<script type="module" src="\/auth\/callback\.js"><\/script>/u);
    assert.doesNotMatch(html, /<script>(?!<\/script>)/u);

    const headCb = await fetch(`${hosted.base}/auth/callback`, { method: "HEAD" });
    assert.equal(headCb.status, 200);
    assert.equal(await headCb.text(), "");
    assert.equal((await fetch(`${hosted.base}/auth/callback`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${hosted.base}/auth/callback/subpath`)).status, 404);

    const jsRes = await fetch(`${hosted.base}/auth/callback.js`);
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.headers.get("content-type"), "text/javascript; charset=utf-8");
    const jsSource = await jsRes.text();
    assert.equal((await fetch(`${hosted.base}/auth/callback.js`, { method: "HEAD" })).status, 200);

    // Execute the exact served `/auth/callback.js` module against a PKCE transaction created by BrowserOAuthClient!
    const localMap = new Map<string, string>();
    const sessionMap = new Map<string, string>();
    const localStorageStub = {
        getItem: (k: string) => localMap.get(k) ?? null,
        setItem: (k: string, v: string) => { localMap.set(k, v); },
        removeItem: (k: string) => { localMap.delete(k); },
    };
    const sessionStorageStub = {
        getItem: (k: string) => sessionMap.get(k) ?? null,
        setItem: (k: string, v: string) => { sessionMap.set(k, v); },
        removeItem: (k: string) => { sessionMap.delete(k); },
    };

    const browserClient = new BrowserOAuthClient({
        acpOrigin: hosted.base,
        webOrigin: hosted.base,
        localStorage: localStorageStub,
        sessionStorage: sessionStorageStub,
        fetch: async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.startsWith(hosted.base)) return fetch(input, init);
            return mockFetch(input, init);
        },
    });
    try {
        let authRedirect = "";
        const started = await browserClient.recoverFromUnauthorized({
            returnTo: "/status/",
            navigate: (url) => { authRedirect = url; },
        });
        assert.equal(started.status, "redirecting");
        const parsedAuth = new URL(authRedirect);
        expectedChallenge = parsedAuth.searchParams.get("code_challenge") ?? "";
        const state = parsedAuth.searchParams.get("state") ?? "";
        assert.equal(sessionMap.has(OIDC_PKCE_STORAGE_KEY), true);

        const callbackMod = await import(
            `data:text/javascript;base64,${Buffer.from(jsSource, "utf8").toString("base64")}`
        ) as {
            runAuthCallback: (opts: {
                search: string;
                fetchImpl: typeof fetch;
                localStorage: typeof localStorageStub;
                sessionStorage: typeof sessionStorageStub;
                replace: (url: string) => void;
            }) => Promise<{ ok: boolean; returnTo: string }>;
        };

        let destination = "";
        const outcome = await callbackMod.runAuthCallback({
            search: `?code=pkce-code-77&state=${encodeURIComponent(state)}`,
            fetchImpl: mockFetch,
            localStorage: localStorageStub,
            sessionStorage: sessionStorageStub,
            replace: (url) => { destination = url; },
        });
        assert.equal(outcome.ok, true);
        assert.equal(destination, "/status/");
        assert.equal(sessionMap.has(OIDC_PKCE_STORAGE_KEY), false);
        assert.equal(localMap.has(OIDC_GRANT_STORAGE_KEY), true);
        assert.deepEqual(await browserClient.accessHeaders(), { Authorization: "Bearer hdr.callback-jwt.sig" });
    } finally {
        browserClient.close();
    }

    hosted.module.stop();
    assert.equal((await fetch(`${hosted.base}/auth/callback`)).status, 503);
});

test("[{§auth-oauth}] {§auth-configuration} {§credential-authority} {§http-admission} admitBearerRequest matrix distinguishes unscoped, identity-only, malformed, fail-closed, and narrowed scopes across scope and scp", async (t) => {
    const { admitBearerRequest } = await import("@plurnk/plurnk-contracts");
    const idp = await startMockOidcProvider("/realms/plurnk");
    t.after(() => idp.close());

    const unsetHosted = await bootAuthModule({
        PLURNK_AUTH_ISSUER: idp.issuer,
        PLURNK_AUTH_CLIENT_ID: "plurnk-cli",
    });
    t.after(() => unsetHosted.close());

    const emptyToken = await idp.sign({ sub: "user-1", aud: "plurnk-cli" });
    const identityToken = await idp.sign({ sub: "user-1", aud: "plurnk-cli", scope: "openid profile email" });
    const unknownToken = await idp.sign({ sub: "user-1", aud: "plurnk-cli", scope: "custom:role" });
    const malformedToken = await idp.sign({ sub: "user-1", aud: "plurnk-cli", scope: "openid files:read:0" });
    const malformedActorToken = await idp.sign({ sub: "user-1", aud: "plurnk-cli", scope: "openid acp:0 actor:0" });
    const symbolicWorkspaceToken = await idp.sign({
        sub: "user-1",
        aud: "plurnk-cli",
        scope: "openid session:gookie actor:gookie acp:gookie files:read:gookie",
    });
    const filesScopeToken = await idp.sign({ sub: "user-1", aud: "plurnk-cli", scope: "openid files:read:12" });
    const filesScpToken = await idp.sign({ sub: "user-1", aud: "plurnk-cli", scp: ["openid", "files:write:12"] });
    const acpToken = await idp.sign({ sub: "user-1", aud: "plurnk-cli", scope: "openid acp" });

    const expectAdmitted = (
        actual: Awaited<ReturnType<typeof admitBearerRequest>>,
        expected: { readonly subject: string; readonly scopes?: readonly string[] },
    ): void => {
        assert.equal(actual.ok, true);
        if (!actual.ok) return;
        assert.equal(typeof actual.expiresAt, "number");
        assert.ok((actual.expiresAt ?? 0) > Date.now());
        assert.equal(typeof actual.identityAssertion, "string");
        const { expiresAt: _expiresAt, identityAssertion: _identityAssertion, ...rest } = actual;
        assert.deepEqual(rest, { ok: true, ...expected });
    };

    expectAdmitted(
        await admitBearerRequest(unsetHosted.credentials, { headers: { authorization: `Bearer ${emptyToken}` } }),
        { subject: "user-1" },
    );
    expectAdmitted(
        await admitBearerRequest(unsetHosted.credentials, { headers: { authorization: `Bearer ${identityToken}` } }),
        { subject: "user-1", scopes: ["openid", "profile", "email"] },
    );
    expectAdmitted(
        await admitBearerRequest(unsetHosted.credentials, { headers: { authorization: `Bearer ${unknownToken}` } }),
        { subject: "user-1", scopes: ["custom:role"] },
    );
    expectAdmitted(
        await admitBearerRequest(unsetHosted.credentials, { headers: { authorization: `Bearer ${filesScopeToken}` } }),
        { subject: "user-1", scopes: ["openid", "files:read:12"] },
    );
    expectAdmitted(
        await admitBearerRequest(unsetHosted.credentials, { headers: { authorization: `Bearer ${symbolicWorkspaceToken}` } }),
        { subject: "user-1", scopes: ["openid", "session:gookie", "actor:gookie", "acp:gookie", "files:read:gookie"] },
    );

    for (const badTok of [malformedToken, malformedActorToken]) {
        const unsetMalformed = await admitBearerRequest(
            unsetHosted.credentials,
            { headers: { authorization: `Bearer ${badTok}` } },
            { domain: "acp:http", codePrefix: "acp/http" },
        );
        assert.equal(unsetMalformed.ok, false);
        if (!unsetMalformed.ok) {
            assert.equal(unsetMalformed.problem.status, 403);
            assert.equal(unsetMalformed.problem.code, "acp/http/capability-scope-malformed");
            assert.equal(unsetMalformed.problem.stage, "authorization");
            assert.equal(unsetMalformed.problem.retryable, false);
            assert.match(unsetMalformed.challenge, /error="insufficient_scope"/u);
        }
    }

    const configuredHosted = await bootAuthModule({
        PLURNK_AUTH_ISSUER: idp.issuer,
        PLURNK_AUTH_CLIENT_ID: "plurnk-cli",
        PLURNK_AUTH_SCOPES: "openid profile acp files:read files:write",
    });
    t.after(() => configuredHosted.close());

    for (const tok of [emptyToken, identityToken, unknownToken]) {
        const res = await admitBearerRequest(
            configuredHosted.credentials,
            { headers: { authorization: `Bearer ${tok}` } },
            { domain: "acp:http", codePrefix: "acp/http" },
        );
        assert.equal(res.ok, false);
        if (!res.ok) {
            assert.equal(res.problem.status, 403);
            assert.equal(res.problem.code, "acp/http/capability-scope-missing");
            assert.match(res.problem.detail, /no recognized capability scope/u);
            assert.match(res.challenge, /error="insufficient_scope", scope="acp files:read files:write"/u);
        }
    }

    const cfgMalformed = await admitBearerRequest(
        configuredHosted.credentials,
        { headers: { authorization: `Bearer ${malformedToken}` } },
    );
    assert.equal(cfgMalformed.ok, false);
    if (!cfgMalformed.ok) assert.equal(cfgMalformed.problem.status, 403);

    const cfgInvalid = await admitBearerRequest(
        configuredHosted.credentials,
        { headers: { authorization: "Bearer invalid-sig" } },
    );
    assert.equal(cfgInvalid.ok, false);
    if (!cfgInvalid.ok) {
        assert.equal(cfgInvalid.problem.status, 401);
        assert.match(cfgInvalid.challenge, /error="invalid_token"/u);
    }

    expectAdmitted(
        await admitBearerRequest(configuredHosted.credentials, { headers: { authorization: `Bearer ${filesScpToken}` } }),
        { subject: "user-1", scopes: ["openid", "files:write:12"] },
    );
    expectAdmitted(
        await admitBearerRequest(configuredHosted.credentials, { headers: { authorization: `Bearer ${symbolicWorkspaceToken}` } }),
        { subject: "user-1", scopes: ["openid", "session:gookie", "actor:gookie", "acp:gookie", "files:read:gookie"] },
    );
    expectAdmitted(
        await admitBearerRequest(configuredHosted.credentials, { headers: { authorization: `Bearer ${acpToken}` } }),
        { subject: "user-1", scopes: ["openid", "acp"] },
    );

    // Simultaneous `scope` string + `scp` array merge symmetrically; empty string `scope: ""` is distinct from absent.
    const bothClaimsToken = await idp.sign({ sub: "user-1", aud: "plurnk-cli", scope: "openid files:read:12", scp: ["files:read:12", "files:write:15"] });
    expectAdmitted(
        await admitBearerRequest(configuredHosted.credentials, { headers: { authorization: `Bearer ${bothClaimsToken}` } }),
        { subject: "user-1", scopes: ["openid", "files:read:12", "files:write:15"] },
    );
    const emptyStringScopeToken = await idp.sign({ sub: "user-1", aud: "plurnk-cli", scope: "" });
    expectAdmitted(
        await admitBearerRequest(unsetHosted.credentials, { headers: { authorization: `Bearer ${emptyStringScopeToken}` } }),
        { subject: "user-1", scopes: [] },
    );
    const wsEmbeddedScpToken = await idp.sign({ sub: "user-1", aud: "plurnk-cli", scp: ["openid files:read:12"] });
    const wsEmbeddedRes = await admitBearerRequest(
        unsetHosted.credentials,
        { headers: { authorization: `Bearer ${wsEmbeddedScpToken}` } },
        { domain: "acp:http", codePrefix: "acp/http" },
    );
    assert.equal(wsEmbeddedRes.ok, false);
    if (!wsEmbeddedRes.ok) {
        assert.equal(wsEmbeddedRes.problem.status, 403);
        assert.equal(wsEmbeddedRes.problem.code, "acp/http/capability-scope-malformed");
    }
});
