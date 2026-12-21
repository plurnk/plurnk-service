import assert from "node:assert/strict";
import test from "node:test";
import { FLOOR } from "../test/harness.ts";
import { resolveModuleOptions } from "./config.ts";

test("[{§auth-configuration}] plurnk-auth defaults to disabled when PLURNK_AUTH_ISSUER is empty and validates package-owned knobs", () => {
    assert.deepEqual(resolveModuleOptions({ env: FLOOR }), {
        authenticates: false,
        hostsJwks: false,
        hostsWagTokenEndpoint: false,
        issuer: "",
        clientId: "",
        audience: "",
        callbackUrl: "",
        scopes: ["openid", "profile", "email"],
        allowedUsers: [],
        allowedWorkloads: [],
        delegates: [],
        wagIssuer: "",
        wagTtlSeconds: 300,
        wagIssuers: [],
        allowOrigin: "*",
    });

    const google = resolveModuleOptions({
        env: {
            ...FLOOR,
            PLURNK_AUTH_ISSUER: "https://Accounts.Google.com",
            PLURNK_AUTH_CLIENT_ID: "12345.apps.googleusercontent.com",
            PLURNK_AUTH_USERS: " alice@example.com , 10987654321 ",
            PLURNK_AUTH_WORKLOADS: " agent/* , spiffe://example/* ",
            PLURNK_AUTH_DELEGATES: " bridge-a , bridge-b , bridge-a ",
        },
    });
    assert.deepEqual(google, {
        authenticates: true,
        hostsJwks: false,
        hostsWagTokenEndpoint: false,
        issuer: "https://accounts.google.com",
        clientId: "12345.apps.googleusercontent.com",
        audience: "12345.apps.googleusercontent.com",
        callbackUrl: "",
        scopes: ["openid", "profile", "email"],
        allowedUsers: ["alice@example.com", "10987654321"],
        allowedWorkloads: ["agent/*", "spiffe://example/*"],
        delegates: ["bridge-a", "bridge-b"],
        wagIssuer: "",
        wagTtlSeconds: 300,
        wagIssuers: [],
        allowOrigin: "*",
    });

    // Preserves path-prefixed OIDC issuers with or without trailing slash (Keycloak vs Authentik).
    assert.equal(
        resolveModuleOptions({ env: { ...FLOOR, PLURNK_AUTH_ISSUER: "https://sso.example.com/realms/plurnk" } }).issuer,
        "https://sso.example.com/realms/plurnk",
    );
    assert.equal(
        resolveModuleOptions({ env: { ...FLOOR, PLURNK_AUTH_ISSUER: "https://auth.example.com/application/o/plurnk/" } }).issuer,
        "https://auth.example.com/application/o/plurnk/",
    );
    assert.equal(
        resolveModuleOptions({ env: { ...FLOOR, PLURNK_AUTH_ISSUER: "http://127.0.0.1:8080" } }).authenticates,
        true,
    );
    assert.equal(
        resolveModuleOptions({ env: { ...FLOOR, PLURNK_AUTH_ISSUER: "http://[::1]:8080" } }).authenticates,
        true,
    );
});

test("[{§auth-configuration}] explicit ModuleOptions override environment values and reject malformed URLs or missing floor keys", () => {
    const customFetch = globalThis.fetch;
    const overridden = resolveModuleOptions({
        env: FLOOR,
        issuer: "https://id.example.com",
        clientId: "web-client",
        audience: "https://plurnk.example.com/acp",
        callbackUrl: "https://web.example.com/auth/callback",
        scopes: ["openid", "email"],
        allowedUsers: ["operator@example.com"],
        delegates: ["plurnkbot-bridge"],
        allowOrigin: "https://web.example.com",
        fetch: customFetch,
    });
    assert.deepEqual(overridden, {
        authenticates: true,
        hostsJwks: false,
        hostsWagTokenEndpoint: false,
        issuer: "https://id.example.com",
        clientId: "web-client",
        audience: "https://plurnk.example.com/acp",
        callbackUrl: "https://web.example.com/auth/callback",
        scopes: ["openid", "email"],
        allowedUsers: ["operator@example.com"],
        allowedWorkloads: [],
        delegates: ["plurnkbot-bridge"],
        wagIssuer: "",
        wagTtlSeconds: 300,
        wagIssuers: [],
        allowOrigin: "https://web.example.com",
        fetch: customFetch,
    });

    for (const key of Object.keys(FLOOR)) {
        const partial = { ...FLOOR };
        delete partial[key];
        assert.throws(() => resolveModuleOptions({ env: partial }), new RegExp(`${key} is missing from the assembled environment floor`, "u"));
    }

    assert.throws(
        () => resolveModuleOptions({ env: { ...FLOOR, PLURNK_AUTH_ISSUER: "http://remote-idp.example.com" } }),
        /PLURNK_AUTH_ISSUER must use https:\/\//u,
    );
    assert.throws(
        () => resolveModuleOptions({ env: { ...FLOOR, PLURNK_AUTH_ISSUER: "https://id.example.com?foo=1" } }),
        /must not include credentials, query parameters, or fragments/u,
    );
    assert.throws(
        () => resolveModuleOptions({ env: { ...FLOOR, PLURNK_AUTH_ISSUER: "not a url" } }),
        /must be a valid URL/u,
    );
    assert.throws(
        () => resolveModuleOptions({ env: { ...FLOOR, PLURNK_AUTH_CALLBACK: "https://web.example.com/cb#frag" } }),
        /without credentials or fragment/u,
    );
    assert.throws(
        () => resolveModuleOptions({ env: { ...FLOOR, PLURNK_AUTH_CALLBACK: "ftp://web.example.com/cb" } }),
        /must be an http\(s\) URL/u,
    );
    assert.throws(
        () => resolveModuleOptions({ env: { ...FLOOR, PLURNK_AUTH_ALLOW_ORIGIN: "https://web.example.com/path" } }),
        /single http\(s\) origin/u,
    );
    assert.throws(
        () => resolveModuleOptions({ env: FLOOR, issuer: 123 as unknown as string }),
        /ModuleOptions\.issuer must be a string/u,
    );
    assert.throws(
        () => resolveModuleOptions({ env: FLOOR, scopes: 123 as unknown as string }),
        /PLURNK_AUTH_SCOPES must be a string or string array/u,
    );
    assert.throws(
        () => resolveModuleOptions({ env: FLOOR, allowedUsers: 123 as unknown as string }),
        /PLURNK_AUTH_USERS must be a comma-separated string or string array/u,
    );
    assert.throws(
        () => resolveModuleOptions({ env: FLOOR, delegates: 123 as unknown as string }),
        /PLURNK_AUTH_DELEGATES must be a comma-separated string or string array/u,
    );
    assert.throws(
        () => resolveModuleOptions({ env: { ...FLOOR, PLURNK_AUTH_SCOPES: "openid files:read:0" } }),
        /PLURNK_AUTH_SCOPES contains malformed capability scope\(s\): files:read:0/u,
    );
    assert.throws(
        () => resolveModuleOptions({ env: FLOOR, scopes: ["acp:0", "actor:0", "files:bad"] }),
        /PLURNK_AUTH_SCOPES contains malformed capability scope\(s\): acp:0, actor:0, files:bad/u,
    );
    assert.deepEqual(
        resolveModuleOptions({
            env: {
                ...FLOOR,
                PLURNK_AUTH_SCOPES: "openid acp acp:gookie session:gookie actor:gookie files:read:workspace-alpha files:write:12",
            },
        }).scopes,
        ["openid", "acp", "acp:gookie", "session:gookie", "actor:gookie", "files:read:workspace-alpha", "files:write:12"],
    );
    const wagCfg = resolveModuleOptions({
        env: {
            ...FLOOR,
            PLURNK_AUTH_WAG_ISSUER: "https://plurnk-a.example.com/",
            PLURNK_AUTH_WAG_TTL_SECONDS: "180",
            PLURNK_AUTH_WAG_ISSUERS: "https://agents.example.com=session:gookie actor:gookie files:read:gookie mcp:github:list_issues, https://peer.example.com=acp:gookie",
        },
    });
    assert.equal(wagCfg.authenticates, true);
    assert.equal(wagCfg.hostsJwks, true);
    assert.equal(wagCfg.hostsWagTokenEndpoint, true);
    assert.equal(wagCfg.wagIssuer, "https://plurnk-a.example.com");
    assert.equal(wagCfg.wagTtlSeconds, 180);
    assert.deepEqual(wagCfg.wagIssuers, [
        { issuer: "https://agents.example.com", scopes: ["session:gookie", "actor:gookie", "files:read:gookie", "mcp:github:list_issues"] },
        { issuer: "https://peer.example.com", scopes: ["acp:gookie"] },
    ]);
    assert.throws(
        () => resolveModuleOptions({ env: { ...FLOOR, PLURNK_AUTH_WAG_ISSUERS: "https://agents.example.com=files:bad" } }),
        /PLURNK_AUTH_WAG_ISSUERS contains malformed capability scope\(s\): files:bad/u,
    );
});
