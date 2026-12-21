import assert from "node:assert/strict";
import { createPrivateKey, randomUUID, sign, type JsonWebKeyInput } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { admitBearerRequest } from "@plurnk/plurnk-contracts";
import { decodeProtectedHeader } from "jose";
import { bootAuthModule, FLOOR, makeCredentials, makeWorkloadIdentity, startMockOidcProvider } from "../test/harness.ts";
import { Module } from "./index.ts";

test("{§auth-wag} {§workload-identity} WorkloadIdentityModule persists 0600 ES256 keypairs across restarts and signs oauth-wag+jwt even without an HTTP listener", async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), "plurnk-wag-key-"));
    t.after(() => rm(stateDir, { recursive: true, force: true }));

    const [identityMod1] = Module.createModules({
        env: { ...FLOOR, PLURNK_AUTH_WAG_ISSUER: "https://plurnk-headless.example.com" },
    });
    const wi1 = makeWorkloadIdentity();
    identityMod1.setup({
        credentials: makeCredentials(),
        workloadIdentity: wi1,
        httpAddress: () => {
            throw new Error("no HTTP listener");
        },
        serviceStateDirectory: async () => stateDir,
    });

    const face1 = wi1.face();
    assert.ok(face1 !== null);
    assert.equal(face1.issuer(), "https://plurnk-headless.example.com");
    const jwks1 = await face1.jwks();
    assert.equal(jwks1.keys.length, 1);
    const kid1 = jwks1.keys[0]?.kid;
    assert.equal(typeof kid1, "string");

    const keyStat = await stat(join(stateDir, "workload-signing-key.json"));
    assert.equal(keyStat.mode & 0o777, 0o600);

    const signed = await face1.signGrant({
        subject: "agent/0123456789abcdef0123456789abcdef",
        audience: "https://as.example.com/oauth/token",
        scope: "issues:read",
    });
    assert.equal(signed.issuer, "https://plurnk-headless.example.com");
    assert.equal(signed.subject, "agent/0123456789abcdef0123456789abcdef");
    assert.equal(decodeProtectedHeader(signed.assertion).typ, "oauth-wag+jwt");
    assert.equal(decodeProtectedHeader(signed.assertion).kid, kid1);

    // Second boot reuses the exact persisted ES256 keypair and kid.
    const [identityMod2] = Module.createModules({
        env: { ...FLOOR, PLURNK_AUTH_WAG_ISSUER: "https://plurnk-headless.example.com" },
    });
    const wi2 = makeWorkloadIdentity();
    identityMod2.setup({
        credentials: makeCredentials(),
        workloadIdentity: wi2,
        httpAddress: () => ({ host: "", port: 0 }),
        serviceStateDirectory: async () => stateDir,
    });
    const jwks2 = await wi2.face()!.jwks();
    assert.equal(jwks2.keys[0]?.kid, kid1);
});

test("{§auth-oauth} {§auth-wag} OidcVerifier rejects unexchanged typ=oauth-wag+jwt bearer tokens and admits PLURNK_AUTH_WORKLOADS slash subjects", async (t) => {
    const idp = await startMockOidcProvider();
    t.after(() => idp.close());

    const hosted = await bootAuthModule({
        PLURNK_AUTH_ISSUER: idp.issuer,
        PLURNK_AUTH_USERS: "alice@example.com",
        PLURNK_AUTH_WORKLOADS: "agent/*",
    });
    t.after(() => hosted.close());

    // RFC 8725 explicit-typing confusion defense: raw WAG or ID-JAG assertions must never verify as bearer tokens.
    const rawWag = await idp.sign(
        { sub: "agent/7f3d9as3", jti: "nonce-1" },
        { typ: "oauth-wag+jwt" },
    );
    assert.equal(await hosted.credentials.verify(rawWag), null);
    for (const jagTyp of ["oauth-id-jag+jwt", "application/oauth-id-jag+jwt"]) {
        const rawJag = await idp.sign(
            { sub: "alice-sub", email: "alice@example.com", email_verified: true, jti: "jag-1" },
            { typ: jagTyp },
        );
        assert.equal(await hosted.credentials.verify(rawJag), null);
    }

    // OIDC identity JWT populates identityAssertion, whereas RFC 9068 `at+jwt` access token omits it.
    const oidcIdToken = await idp.sign({ sub: "alice-sub", email: "alice@example.com", email_verified: true });
    const verifiedOidc = await hosted.credentials.verify(oidcIdToken);
    assert.ok(verifiedOidc !== null);
    assert.equal(verifiedOidc.identityAssertion, oidcIdToken);

    // Exchanged access token (`typ: "at+jwt"`) for `agent/7f3d9as3` verifies, omits identityAssertion, and derives slash-free handle.
    const exchangedAt = await idp.sign(
        { sub: "agent/7f3d9as3", scope: "session:1 files:read:1" },
        { typ: "at+jwt" },
    );
    const verified = await hosted.credentials.verify(exchangedAt);
    assert.ok(verified !== null);
    assert.equal(verified.subject, "agent/7f3d9as3");
    assert.equal(verified.handle, "agent_7f3d9as3");
    assert.equal(verified.identityAssertion, undefined);
    assert.deepEqual(verified.scopes, ["session:1", "files:read:1"]);

    // Non-matching workload sub is rejected when PLURNK_AUTH_USERS + PLURNK_AUTH_WORKLOADS are set.
    const rogueWorkload = await idp.sign(
        { sub: "rogue/999", scope: "acp" },
        { typ: "at+jwt" },
    );
    assert.equal(await hosted.credentials.verify(rogueWorkload), null);
});

test("{§auth-wag} {§credential-authority} peer-to-peer POST /auth/token exchanges oauth-wag+jwt assertions, enforces single-use jti and capability ceilings, and verifies minted at+jwt", async (t) => {
    // Peer A: workload platform publishing `/.well-known/jwks.json`
    const peerA = await bootAuthModule({
        PLURNK_AUTH_WAG_ISSUER: "http://127.0.0.1:1",
    });
    t.after(() => peerA.close());
    // Re-boot Peer A with its real loopback origin as `PLURNK_AUTH_WAG_ISSUER`
    const peerAIssuerHost = await bootAuthModule({});
    const peerAOrigin = peerAIssuerHost.base;
    await peerAIssuerHost.close();

    const platform = await bootAuthModule({
        PLURNK_AUTH_WAG_ISSUER: "http://127.0.0.1",
    });
    t.after(() => platform.close());

    // Use `platform.base` directly (when `PLURNK_AUTH_WAG_ISSUER` is set to `platform.base` on a second instance? No, boot `sender` first, then configure `receiver` trusting `sender.base`!)
    const sender = await bootAuthModule({
        PLURNK_AUTH_WAG_ISSUERS: "http://127.0.0.1:9=acp",
    });
    t.after(() => sender.close());

    const receiver = await bootAuthModule({
        PLURNK_AUTH_SCOPES: "acp session:1 files:read:1 files:write:1 mcp:github:list_issues",
        PLURNK_AUTH_WAG_ISSUERS: `${sender.base}=session:1 files:read:1 mcp:github:list_issues`,
    });
    t.after(() => receiver.close());

    // Discovery checks on receiver
    const prmRes = await fetch(`${receiver.base}/.well-known/oauth-protected-resource`);
    assert.equal(prmRes.status, 200);
    const prm = (await prmRes.json()) as { resource: string; authorization_servers: string[] };
    assert.equal(prm.resource, receiver.base);
    assert.deepEqual(prm.authorization_servers, [receiver.base]);

    const asRes = await fetch(`${receiver.base}/.well-known/oauth-authorization-server`);
    assert.equal(asRes.status, 200);
    const asMeta = (await asRes.json()) as { token_endpoint: string; jwks_uri: string; grant_types_supported: string[] };
    assert.equal(asMeta.token_endpoint, `${receiver.base}/auth/token`);
    assert.equal(asMeta.jwks_uri, `${receiver.base}/.well-known/jwks.json`);
    assert.deepEqual(asMeta.grant_types_supported, ["urn:ietf:params:oauth:grant-type:jwt-bearer"]);

    // Sign a WAG assertion on `sender` targeting `receiver`
    const signedGrant = await sender.workloadIdentity.face()!.signGrant({
        subject: "agent/deadbeefcafebabe0123456789abcdef",
        audience: receiver.base,
    });

    // Raw WAG assertion rejected directly as bearer token on receiver
    assert.equal(await receiver.credentials.verify(signedGrant.assertion), null);

    // 1. Exchange WAG assertion at `POST /auth/token` (default ceiling scopes)
    const tokenRes = await fetch(`${receiver.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: signedGrant.assertion,
            resource: receiver.base,
        }).toString(),
    });
    assert.equal(tokenRes.status, 200);
    const tokenJson = (await tokenRes.json()) as { access_token: string; token_type: string; scope: string; expires_in: number };
    assert.equal(tokenJson.token_type, "Bearer");
    assert.equal(tokenJson.scope, "session:1 files:read:1 mcp:github:list_issues");

    // Verify minted `at+jwt` via `receiver.credentials.verify`
    const claims = await receiver.credentials.verify(tokenJson.access_token);
    assert.ok(claims !== null);
    assert.equal(claims.subject, "agent/deadbeefcafebabe0123456789abcdef");
    assert.equal(claims.handle, "agent_deadbeefcafebabe0123456789abcdef");
    assert.deepEqual(claims.scopes, ["session:1", "files:read:1", "mcp:github:list_issues"]);

    // 2. Replay of the same `jti` MUST be rejected (`400 invalid_grant`)
    const replayRes = await fetch(`${receiver.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: signedGrant.assertion,
        }).toString(),
    });
    assert.equal(replayRes.status, 400);
    const replayErr = (await replayRes.json()) as { error: string };
    assert.equal(replayErr.error, "invalid_grant");

    // 3. Requesting a scope outside the trusted platform's ceiling (`files:write:1` or `acp`) MUST fail `400 invalid_scope`
    const overBroadGrant = await sender.workloadIdentity.face()!.signGrant({
        subject: "agent/deadbeefcafebabe0123456789abcdef",
        audience: receiver.base,
    });
    const overBroadRes = await fetch(`${receiver.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: overBroadGrant.assertion,
            scope: "acp",
        }).toString(),
    });
    assert.equal(overBroadRes.status, 400);
    const overBroadErr = (await overBroadRes.json()) as { error: string };
    assert.equal(overBroadErr.error, "invalid_scope");

    // 4. Requesting a strict subset (`session:1 mcp:github:list_issues`) succeeds with narrowed token
    const narrowedGrant = await sender.workloadIdentity.face()!.signGrant({
        subject: "agent/deadbeefcafebabe0123456789abcdef",
        audience: receiver.base,
    });
    const narrowedRes = await fetch(`${receiver.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: narrowedGrant.assertion,
            scope: "session:1 mcp:github:list_issues",
        }).toString(),
    });
    assert.equal(narrowedRes.status, 200);
    const narrowedJson = (await narrowedRes.json()) as { access_token: string; scope: string };
    assert.equal(narrowedJson.scope, "session:1 mcp:github:list_issues");

    // 5. Mismatched RFC 8707 `resource` indicator fails `400 invalid_target`
    const badResourceGrant = await sender.workloadIdentity.face()!.signGrant({
        subject: "agent/deadbeefcafebabe0123456789abcdef",
        audience: receiver.base,
    });
    const badResourceRes = await fetch(`${receiver.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: badResourceGrant.assertion,
            resource: peerAOrigin,
        }).toString(),
    });
    assert.equal(badResourceRes.status, 400);
    const badResourceErr = (await badResourceRes.json()) as { error: string };
    assert.equal(badResourceErr.error, "invalid_target");
});

test("{§auth-wag} {§mcp-ema} {§credential-authority} POST /auth/token redeems typ=oauth-id-jag+jwt assertions from trusted enterprise IdPs and enforces resource, authenticating client_id, and single-use jti", async (t) => {
    const idp = await startMockOidcProvider("/oauth2");
    t.after(() => idp.close());

    const receiver = await bootAuthModule({
        PLURNK_AUTH_SCOPES: "acp session:1 mcp",
        PLURNK_AUTH_WAG_ISSUERS: `${idp.issuer}=session:1 mcp`,
    });
    t.after(() => receiver.close());

    const basicHeader = `Basic ${Buffer.from("finance-mcp-client:secret-123", "utf8").toString("base64")}`;
    const validJag = await idp.sign(
        {
            sub: "alice@acme.com",
            aud: receiver.base,
            resource: `${receiver.base}/mcp`,
            client_id: "finance-mcp-client",
            jti: "jag-nonce-1",
            nickname: "alice",
            name: "Alice Doe",
            picture: "https://avatars.example.com/alice.png",
            locale: "fr-CA",
            zoneinfo: "America/Toronto",
        },
        { typ: "oauth-id-jag+jwt" },
    );

    // 1. Valid ID-JAG exchange with matching HTTP Basic client_id mints short-lived `at+jwt`
    const okRes = await fetch(`${receiver.base}/auth/token`, {
        method: "POST",
        headers: {
            "content-type": "application/x-www-form-urlencoded",
            authorization: basicHeader,
        },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: validJag,
        }).toString(),
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { access_token: string; scope: string };
    assert.equal(okBody.scope, "session:1 mcp");
    const verified = await receiver.credentials.verify(okBody.access_token);
    assert.ok(verified !== null);
    assert.equal(verified.subject, "alice@acme.com");
    assert.equal(verified.handle, "alice");
    assert.equal(verified.name, "Alice Doe");
    assert.equal(verified.picture, "https://avatars.example.com/alice.png");
    assert.equal(verified.locale, "fr-CA");
    assert.equal(verified.zoneinfo, "America/Toronto");
    assert.equal(verified.identityAssertion, undefined);

    // 2. Single-use `jti` replay is rejected
    const replayRes = await fetch(`${receiver.base}/auth/token`, {
        method: "POST",
        headers: {
            "content-type": "application/x-www-form-urlencoded",
            authorization: basicHeader,
        },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: validJag,
        }).toString(),
    });
    assert.equal(replayRes.status, 400);
    assert.equal(((await replayRes.json()) as { error: string }).error, "invalid_grant");

    // 3. Mismatched authenticating `client_id` is rejected
    const clientMismatchJag = await idp.sign(
        {
            sub: "alice@acme.com",
            aud: receiver.base,
            resource: `${receiver.base}/mcp`,
            client_id: "finance-mcp-client",
            jti: "jag-nonce-2",
        },
        { typ: "oauth-id-jag+jwt" },
    );
    const wrongClientRes = await fetch(`${receiver.base}/auth/token`, {
        method: "POST",
        headers: {
            "content-type": "application/x-www-form-urlencoded",
            authorization: `Basic ${Buffer.from("other-client:secret", "utf8").toString("base64")}`,
        },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: clientMismatchJag,
        }).toString(),
    });
    assert.equal(wrongClientRes.status, 400);
    assert.equal(((await wrongClientRes.json()) as { error: string }).error, "invalid_grant");

    // 4. Mismatched embedded `resource` claim fails `400 invalid_target`
    const wrongResourceJag = await idp.sign(
        {
            sub: "alice@acme.com",
            aud: receiver.base,
            resource: "https://other-mcp.example/mcp",
            client_id: "finance-mcp-client",
            jti: "jag-nonce-3",
        },
        { typ: "oauth-id-jag+jwt" },
    );
    const wrongResourceRes = await fetch(`${receiver.base}/auth/token`, {
        method: "POST",
        headers: {
            "content-type": "application/x-www-form-urlencoded",
            authorization: basicHeader,
        },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: wrongResourceJag,
        }).toString(),
    });
    assert.equal(wrongResourceRes.status, 400);
    assert.equal(((await wrongResourceRes.json()) as { error: string }).error, "invalid_target");
});

test("{§auth-wag} {§auth-oauth} {§credential-authority} zero-IdP local operator WAG exchange admits self-signed 0600 keypair assertions for sub=operator while confining external symbolic workspace WAG issuers", async (t) => {
    const daemonStateDir = await mkdtemp(join(tmpdir(), "plurnk-local-wag-daemon-"));
    const bridgeStateDir = await mkdtemp(join(tmpdir(), "plurnk-local-wag-bridge-"));
    t.after(async () => {
        await rm(daemonStateDir, { recursive: true, force: true });
        await rm(bridgeStateDir, { recursive: true, force: true });
    });

    const externalBridge = await bootAuthModule(
        { PLURNK_AUTH_WAG_ISSUERS: "http://127.0.0.1:9=acp" },
        { stateDir: bridgeStateDir },
    );
    t.after(() => externalBridge.close());

    const daemon = await bootAuthModule(
        {
            PLURNK_AUTH_ISSUER: "",
            PLURNK_AUTH_SCOPES: "actor:gookie files:read:gookie",
            PLURNK_AUTH_WAG_ISSUERS: `${externalBridge.base}=actor:gookie files:read:gookie`,
        },
        { stateDir: daemonStateDir },
    );
    t.after(() => daemon.close());

    // Materialize both 0600 workload-signing-key.json files
    assert.equal((await fetch(`${daemon.base}/.well-known/jwks.json`)).status, 200);
    assert.equal((await fetch(`${externalBridge.base}/.well-known/jwks.json`)).status, 200);

    // 1. Protected Resource Metadata advertises [daemon.base] when PLURNK_AUTH_ISSUER is empty
    const prmRes = await fetch(`${daemon.base}/.well-known/oauth-protected-resource`);
    assert.equal(prmRes.status, 200);
    const prm = (await prmRes.json()) as {
        resource: string;
        authorization_servers: string[];
        redirect_uri?: string;
    };
    assert.equal(prm.resource, daemon.base);
    assert.deepEqual(prm.authorization_servers, [daemon.base]);
    assert.equal(prm.redirect_uri, undefined);

    // Read local 0600 workload-signing-key.json and sign ES256 oauth-wag+jwt using built-in node:crypto
    const keyFile = join(daemonStateDir, "workload-signing-key.json");
    assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
    const storedKey = JSON.parse(await readFile(keyFile, "utf8")) as {
        kid: string;
        privateJwk: JsonWebKeyInput["key"];
    };
    const bridgeKey = JSON.parse(await readFile(join(bridgeStateDir, "workload-signing-key.json"), "utf8")) as {
        kid: string;
        privateJwk: JsonWebKeyInput["key"];
    };

    const signNodeCryptoWag = (
        key: { kid: string; privateJwk: JsonWebKeyInput["key"] },
        claims: Record<string, unknown>,
        headerOverrides: Record<string, unknown> = {},
    ): string => {
        const privateKey = createPrivateKey({ key: key.privateJwk, format: "jwk" });
        const iat = Math.floor(Date.now() / 1000);
        const headerSeg = Buffer.from(
            JSON.stringify({
                alg: "ES256",
                typ: "oauth-wag+jwt",
                kid: key.kid,
                ...headerOverrides,
            }),
            "utf8",
        ).toString("base64url");
        const payloadSeg = Buffer.from(
            JSON.stringify({
                iss: daemon.base,
                sub: "operator",
                aud: daemon.base,
                iat,
                exp: iat + 60,
                jti: randomUUID(),
                ...claims,
            }),
            "utf8",
        ).toString("base64url");
        const signingInput = `${headerSeg}.${payloadSeg}`;
        const sig = sign("sha256", Buffer.from(signingInput, "utf8"), {
            key: privateKey,
            dsaEncoding: "ieee-p1363",
        }).toString("base64url");
        return `${signingInput}.${sig}`;
    };

    // 2. Local operator assertion requesting "acp" succeeds despite confined external PLURNK_AUTH_WAG_ISSUERS ceiling
    const opAssertion = signNodeCryptoWag(storedKey, { scope: "acp" });
    const exchangeRes = await fetch(`${daemon.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: opAssertion,
            resource: daemon.base,
            scope: "acp",
        }).toString(),
    });
    assert.equal(exchangeRes.status, 200);
    const exchangeBody = (await exchangeRes.json()) as {
        access_token: string;
        token_type: string;
        scope: string;
        expires_in: number;
    };
    assert.equal(exchangeBody.token_type, "Bearer");
    assert.equal(exchangeBody.scope, "acp");

    const admittedOp = await admitBearerRequest(daemon.credentials, {
        headers: { authorization: `Bearer ${exchangeBody.access_token}` },
    });
    assert.equal(admittedOp.ok, true);
    if (admittedOp.ok) {
        assert.equal(admittedOp.subject, "operator");
        assert.deepEqual(admittedOp.scopes, ["acp"]);
    }

    // 3. Single-use (iss, jti) replay defense rejects replaying the same operator assertion
    const replayRes = await fetch(`${daemon.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: opAssertion,
        }).toString(),
    });
    assert.equal(replayRes.status, 400);
    assert.equal(((await replayRes.json()) as { error: string }).error, "invalid_grant");

    // 4. Local operator can request narrowed symbolic workspace scopes (or default to "acp" with aud=/auth/token)
    const narrowedAssertion = signNodeCryptoWag(storedKey, {
        aud: `${daemon.base}/auth/token`,
        scope: "session:gookie acp:gookie",
    });
    const narrowedRes = await fetch(`${daemon.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: narrowedAssertion,
        }).toString(),
    });
    assert.equal(narrowedRes.status, 200);
    assert.equal(((await narrowedRes.json()) as { scope: string }).scope, "session:gookie acp:gookie");

    const defaultScopeAssertion = signNodeCryptoWag(storedKey, {});
    const defaultScopeRes = await fetch(`${daemon.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: defaultScopeAssertion,
        }).toString(),
    });
    assert.equal(defaultScopeRes.status, 200);
    assert.equal(((await defaultScopeRes.json()) as { scope: string }).scope, "acp");

    // Malformed scope or escalating form scope above narrowed assertion scope fails 400 invalid_scope
    const badScopeAssertion = signNodeCryptoWag(storedKey, { scope: "actor:0" });
    const badScopeRes = await fetch(`${daemon.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: badScopeAssertion,
        }).toString(),
    });
    assert.equal(badScopeRes.status, 400);
    assert.equal(((await badScopeRes.json()) as { error: string }).error, "invalid_scope");

    const cappedAssertion = signNodeCryptoWag(storedKey, { scope: "files:read:gookie" });
    const escalateRes = await fetch(`${daemon.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: cappedAssertion,
            scope: "acp",
        }).toString(),
    });
    assert.equal(escalateRes.status, 400);
    assert.equal(((await escalateRes.json()) as { error: string }).error, "invalid_scope");

    // 5. Security boundaries: non-"operator" sub, wrong signing key, or forged external issuer using daemon's local key all fail
    for (const rejectedAssertion of [
        signNodeCryptoWag(storedKey, { sub: "agent/0123456789abcdef" }),
        signNodeCryptoWag(bridgeKey, { sub: "operator", iss: daemon.base }),
        signNodeCryptoWag(storedKey, { sub: "operator" }, { kid: "wrong-kid" }),
        signNodeCryptoWag(storedKey, { iss: externalBridge.base, sub: "agent/forged" }),
    ]) {
        const res = await fetch(`${daemon.base}/auth/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
                assertion: rejectedAssertion,
            }).toString(),
        });
        assert.equal(res.status, 400);
        assert.equal(((await res.json()) as { error: string }).error, "invalid_grant");
    }

    // 6. External bridge remains strictly confined to `actor:gookie files:read:gookie` even if it claims sub="operator"
    const bridgeOverreach = await externalBridge.workloadIdentity.face()!.signGrant({
        subject: "operator",
        audience: daemon.base,
        scope: "acp",
    });
    const bridgeOverreachRes = await fetch(`${daemon.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: bridgeOverreach.assertion,
        }).toString(),
    });
    assert.equal(bridgeOverreachRes.status, 400);
    assert.equal(((await bridgeOverreachRes.json()) as { error: string }).error, "invalid_scope");

    const bridgeSymbolicOk = await externalBridge.workloadIdentity.face()!.signGrant({
        subject: "agent/bridge-worker-1",
        audience: daemon.base,
        scope: "actor:gookie files:read:gookie",
    });
    const bridgeSymbolicRes = await fetch(`${daemon.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: bridgeSymbolicOk.assertion,
        }).toString(),
    });
    assert.equal(bridgeSymbolicRes.status, 200);
    const bridgeToken = ((await bridgeSymbolicRes.json()) as { access_token: string }).access_token;
    const admittedBridge = await admitBearerRequest(daemon.credentials, {
        headers: { authorization: `Bearer ${bridgeToken}` },
    });
    assert.equal(admittedBridge.ok, true);
    if (admittedBridge.ok) {
        assert.equal(admittedBridge.subject, "agent/bridge-worker-1");
        assert.deepEqual(admittedBridge.scopes, ["actor:gookie", "files:read:gookie"]);
    }

    // 7. When PLURNK_AUTH_ISSUER is configured, local self-signed operator WAG exchange is disabled
    const idp = await startMockOidcProvider();
    t.after(() => idp.close());
    const oidcStateDir = await mkdtemp(join(tmpdir(), "plurnk-oidc-wag-daemon-"));
    t.after(() => rm(oidcStateDir, { recursive: true, force: true }));
    const oidcDaemon = await bootAuthModule(
        {
            PLURNK_AUTH_ISSUER: idp.issuer,
            PLURNK_AUTH_WAG_ISSUERS: `${externalBridge.base}=actor:gookie`,
        },
        { stateDir: oidcStateDir },
    );
    t.after(() => oidcDaemon.close());
    await fetch(`${oidcDaemon.base}/.well-known/jwks.json`);
    const oidcDaemonKey = JSON.parse(
        await readFile(join(oidcStateDir, "workload-signing-key.json"), "utf8"),
    ) as { kid: string; privateJwk: JsonWebKeyInput["key"] };
    const oidcSelfAssertion = signNodeCryptoWag(oidcDaemonKey, {
        iss: oidcDaemon.base,
        aud: oidcDaemon.base,
        scope: "acp",
    });
    const oidcSelfRes = await fetch(`${oidcDaemon.base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: oidcSelfAssertion,
        }).toString(),
    });
    assert.equal(oidcSelfRes.status, 400);
    assert.equal(((await oidcSelfRes.json()) as { error: string }).error, "invalid_grant");
});
