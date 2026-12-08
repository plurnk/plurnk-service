import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { BrowserOAuthClient, OIDC_GRANT_STORAGE_KEY, OIDC_PKCE_STORAGE_KEY } from "@plurnk/plurnk-contracts";
import daemonModuleEntry from "./daemon-module.ts";
import { bootAuthModule, FLOOR, startMockOidcProvider } from "../test/harness.ts";
import { Module } from "./index.ts";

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
        const fromDaemonEntry = daemonModuleEntry();
        assert.ok(fromDaemonEntry instanceof Module);
        assert.deepEqual(fromDaemonEntry.mounts, []);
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

    // Explicit PLURNK_AUTH_CALLBACK and empty PLURNK_AUTH_ALLOW_ORIGIN:
    const customCallback = await bootAuthModule({
        PLURNK_AUTH_ISSUER: idp.issuer,
        PLURNK_AUTH_CALLBACK: "https://frontend.example.com/oauth/cb",
        PLURNK_AUTH_ALLOW_ORIGIN: "",
    });
    t.after(() => customCallback.close());

    assert.deepEqual(customCallback.module.mounts, ["/.well-known/oauth-protected-resource"]);
    assert.equal((await fetch(`${customCallback.base}/auth/callback`)).status, 404);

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

    // 3b. OIDC profile claims (`preferred_username`, `name`) project handle and display name while keeping sub canonical, and unverified email never derives a fallback handle.
    const profileToken = await idp.sign({
        sub: "sub-allowed",
        aud: "plurnk-cli",
        preferred_username: "alice_dev",
        name: "Alice Smith",
    });
    const verifiedProfile = await hosted.credentials.verify(profileToken);
    assert.ok(verifiedProfile !== null);
    assert.equal(verifiedProfile.subject, "sub-allowed");
    assert.equal(verifiedProfile.handle, "alice_dev");
    assert.equal(verifiedProfile.name, "Alice Smith");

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
