import test from "node:test";
import assert from "node:assert/strict";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import ConfigPolicy from "./ConfigPolicy.ts";
import { OperationFailureError } from "../sql/results.ts";

test("{§operator-config-precedence} hard floor refuses bind-time, host-confinement, and family-managed keys regardless of allowlist", () => {
    const wideOpen: NodeJS.ProcessEnv = { PLURNK_SERVICE_CLIENT_CONFIG: "*" };

    const bindTime = [
        "PLURNK_HOST",
        "PLURNK_PORT",
        "PLURNK_SOCKET",
        "PLURNK_SERVICE_DB_PATH",
        "PLURNK_SERVICE_STATE_ROOT",
        "PLURNK_SERVICE_AUTO_VACUUM",
        "PLURNK_SERVICE_EXTENSIONS",
        "PLURNK_SERVICE_SQLITE_TIMEOUT_MS",
        "PLURNK_SERVICE_SQLITE_READERS",
        "PLURNK_SERVICE_SQLITE_JOURNAL_SIZE_LIMIT",
        "PLURNK_AUTH_ISSUER",
        "PLURNK_AUTH_AUDIENCE",
    ];
    for (const key of bindTime) {
        assert.deepEqual(ConfigPolicy.classifyHostOnly(key), { kind: "bind-time" }, key);
        for (const scope of ["service", "workspace"] as const) {
            const decision = ConfigPolicy.checkEditable(key, scope, wideOpen);
            assert.equal(decision.ok, false, `${key} at ${scope}`);
            if (!decision.ok) {
                assert.equal(decision.status, 403);
                assert.equal(decision.code, "config-host-only");
            }
            const cliDecision = ConfigPolicy.checkEditable(key, scope, wideOpen, { enforceAllowlist: false });
            assert.equal(cliDecision.ok, false, `${key} even without allowlist`);
        }
    }

    const confinement = [
        "PLURNK_SERVICE_CLIENT_CONFIG",
        "PLURNK_SERVICE_PROJECT_ROOT_BASE",
        "PLURNK_PROVIDERS_PROVIDER_ACME_API_KEY_FILE",
        "PLURNK_PROVIDERS_PUBLIC_ONLY",
        "PLURNK_PROVIDERS_HTTPS_ONLY",
        "PLURNK_PROVIDERS_HOSTS",
        "PLURNK_PROVIDERS_PUBLIC_ONLY_fast",
        "PLURNK_PROVIDERS_HTTPS_ONLY_fast",
        "PLURNK_PROVIDERS_HOSTS_fast",
        "PLURNK_SERVICE_EXEC_ENV_INHERIT",
        "PLURNK_SERVICE_EXEC_ENV_INCLUDE",
        "PLURNK_SERVICE_EXEC_ENV_EXCLUDE",
        "PLURNK_SERVICE_EXEC_SCRATCH",
        "PLURNK_SERVICE_EXEC_CONCURRENCY",
        "PLURNK_SERVICE_SHARE_FOLDER",
        "PLURNK_SERVICE_UPDATEABLE",
        "PLURNK_SERVICE_POLICY",
        "PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN",
        "PLURNK_ACP_HISTORY_LOOPS",
        "PLURNK_EXECS_TIMEOUT_MS",
        "PLURNK_EXTENSIONS_PATHS",
        "PLURNK_OTEL_ENABLED",
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "PLURNK_SCHEMES_HTTP_PUBLIC_ONLY",
        "PLURNK_SCHEMES_HTTP_HTTPS_ONLY",
        "PLURNK_SCHEMES_HTTP_HOSTS",
        "PLURNK_SCHEMES_HTTP_MAX_RESPONSE_BYTES",
        "PLURNK_SCHEMES_HTTP_MAX_CONCURRENT",
        "PLURNK_MIMETYPES_BINARY_INPUT_MAX_BYTES",
        "PLURNK_WEB_ENABLED",
        "PLURNK_SERVICE_STORAGE_QUOTA_BYTES",
        "PLURNK_SERVICE_STORAGE_QUOTA_SCOPE",
        "PLURNK_SERVICE_STORAGE_HEADROOM_BYTES",
        "PLURNK_SERVICE_FILE_UPLOAD_MAX_BYTES",
        "PLURNK_SERVICE_FILE_EDIT_MAX_BYTES",
        "PLURNK_SCHEDULE_MIN_INTERVAL_SEC",
        "PLURNK_SCHEDULE_MAX_PER_WORKSPACE",
        "PLURNK_SCHEDULE_MAX_TOTAL",
    ];
    for (const key of confinement) {
        assert.deepEqual(ConfigPolicy.classifyHostOnly(key), { kind: "confinement" }, key);
        assert.equal(ConfigPolicy.isWorkspaceKey(key, wideOpen), false, `${key} is never a workspace key`);
        for (const scope of ["service", "workspace"] as const) {
            const decision = ConfigPolicy.checkEditable(key, scope, wideOpen);
            assert.equal(decision.ok, false, `${key} at ${scope}`);
            if (!decision.ok) {
                assert.equal(decision.status, 403);
                assert.equal(decision.code, "config-host-only");
                assert.equal(decision.extensions?.reason, "confinement");
            }
            const cliDecision = ConfigPolicy.checkEditable(key, scope, wideOpen, { enforceAllowlist: false });
            assert.equal(cliDecision.ok, false, `${key} at ${scope} even without allowlist`);
        }
    }

    const familyManaged: ReadonlyArray<readonly [string, string]> = [
        ["PLURNK_MCP_github", "mcp"],
        ["PLURNK_MCP_WORKSPACE_TRANSPORTS", "mcp"],
        ["PLURNK_SKILLS_lint", "skills"],
        ["PLURNK_PERSONAS_reviewer", "personas"],
        ["PLURNK_SCHEDULE_nightly", "schedule"],
        ["PLURNK_MEMBERS_docs", "members"],
    ];
    for (const [key, family] of familyManaged) {
        assert.deepEqual(ConfigPolicy.classifyHostOnly(key), { kind: "family-managed", family }, key);
        const decision = ConfigPolicy.checkEditable(key, "service", wideOpen);
        assert.equal(decision.ok, false, key);
        if (!decision.ok) {
            assert.equal(decision.status, 403);
            assert.equal(decision.code, "config-family-managed");
            assert.equal(decision.extensions?.family, family);
        }
    }

    // PLURNK_MEMBERS_AUTO_ADD is a service behavior toggle, not a family definition.
    assert.equal(ConfigPolicy.classifyHostOnly("PLURNK_MEMBERS_AUTO_ADD"), null);
    assert.equal(ConfigPolicy.checkEditable("PLURNK_MEMBERS_AUTO_ADD", "service", wideOpen).ok, true);

    // PLURNK_PROVIDERS_PROVIDER_<ID>_API_KEY_ENV is an environment name indirection (not a host path), unlocked at service and workspace scopes (#716).
    assert.equal(ConfigPolicy.classifyHostOnly("PLURNK_PROVIDERS_PROVIDER_ACME_API_KEY_ENV"), null);
    assert.equal(ConfigPolicy.checkEditable("PLURNK_PROVIDERS_PROVIDER_ACME_API_KEY_ENV", "service", wideOpen).ok, true);
    assert.equal(ConfigPolicy.checkEditable("PLURNK_PROVIDERS_PROVIDER_ACME_API_KEY_ENV", "workspace", wideOpen).ok, true);

    // Even under default PLURNK_PROVIDERS_* allowlisting, PLURNK_PROVIDERS_HOSTS and PLURNK_PROVIDERS_HOSTS_<alias> remain host-only (#1852).
    const providersAllowlist: NodeJS.ProcessEnv = { PLURNK_SERVICE_CLIENT_CONFIG: "PLURNK_PROVIDERS_*" };
    for (const hostKey of ["PLURNK_PROVIDERS_HOSTS", "PLURNK_PROVIDERS_HOSTS_fast", "PLURNK_PROVIDERS_HOSTS_local"]) {
        for (const scope of ["service", "workspace", "session"] as const) {
            assert.throws(
                () => ConfigPolicy.assertEditable(hostKey, scope, providersAllowlist),
                (err: unknown) => err instanceof OperationFailureError
                    && err.result.status === 403
                    && err.result.problem?.type === "https://problems.plurnk.xyz/daemon/config/config-host-only",
                `${hostKey} rejected at ${scope}`,
            );
        }
    }
});

test("{§operator-config-precedence} fail-safe allowlist parses none/empty closed and matches exact, prefix globs, and credentials", () => {
    assert.deepEqual(ConfigPolicy.parseAllowlist({}), []);
    assert.deepEqual(ConfigPolicy.parseAllowlist({ PLURNK_SERVICE_CLIENT_CONFIG: "" }), []);
    assert.deepEqual(ConfigPolicy.parseAllowlist({ PLURNK_SERVICE_CLIENT_CONFIG: "   " }), []);
    assert.deepEqual(ConfigPolicy.parseAllowlist({ PLURNK_SERVICE_CLIENT_CONFIG: "none" }), []);
    assert.deepEqual(ConfigPolicy.parseAllowlist({ PLURNK_SERVICE_CLIENT_CONFIG: "NONE" }), []);

    const env: NodeJS.ProcessEnv = {
        PLURNK_SERVICE_CLIENT_CONFIG: "PLURNK_MODEL, PLURNK_MODEL_*, credentials, TZ",
    };
    const allowlist = ConfigPolicy.parseAllowlist(env);
    assert.deepEqual(allowlist, ["PLURNK_MODEL", "PLURNK_MODEL_*", "credentials", "TZ"]);

    assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_MODEL", allowlist, env), true);
    assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_MODEL_FAST", allowlist, env), true);
    assert.equal(ConfigPolicy.matchesAllowlist("OPENAI_API_KEY", allowlist, env), true);
    assert.equal(ConfigPolicy.matchesAllowlist("TZ", allowlist, env), true);
    assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_SERVICE_PROPOSALS", allowlist, env), false);

    // Closed allowlist refuses everything for client callers, while local CLI bypasses allowlist (never hard floor).
    const closed: NodeJS.ProcessEnv = { PLURNK_SERVICE_CLIENT_CONFIG: "none" };
    assert.equal(ConfigPolicy.isAllowlistWritable(ConfigPolicy.parseAllowlist(closed)), false);
    const blocked = ConfigPolicy.checkEditable("PLURNK_MODEL", "service", closed);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.code, "config-not-allowed");
    assert.equal(ConfigPolicy.checkEditable("PLURNK_MODEL", "service", closed, { enforceAllowlist: false }).ok, true);
    assert.equal(ConfigPolicy.checkEditable("PLURNK_PORT", "service", closed, { enforceAllowlist: false }).ok, false);
});

test("{§operator-config-precedence} !pattern deny exclusions win regardless of selector ordering and fail closed on deny-only or malformed tokens (#1597)", () => {
    // 1. Exact deny & prefix-glob deny over credentials, prefix globs, and * in both orders.
    for (const raw of [
        "credentials,!INTERNAL_GATEWAY_API_KEY,PLURNK_PROVIDERS_*,!PLURNK_PROVIDERS_PROVIDER_INTERNAL_*,PLURNK_BASEURL_*,!PLURNK_BASEURL_default",
        "!INTERNAL_GATEWAY_API_KEY,credentials,!PLURNK_PROVIDERS_PROVIDER_INTERNAL_*,PLURNK_PROVIDERS_*,!PLURNK_BASEURL_default,PLURNK_BASEURL_*",
    ]) {
        const hostEnv: NodeJS.ProcessEnv = {
            PLURNK_SERVICE_CLIENT_CONFIG: raw,
            PLURNK_PROVIDERS_PROVIDER_INTERNAL_ADAPTER: "openai-compatible",
            PLURNK_PROVIDERS_PROVIDER_INTERNAL_API_KEY_ENV: "INTERNAL_GATEWAY_API_KEY",
        };
        ConfigPolicy.validateAllowlist(hostEnv);
        const allowlist = ConfigPolicy.parseAllowlist(hostEnv);
        assert.equal(ConfigPolicy.isAllowlistWritable(allowlist), true);

        assert.equal(ConfigPolicy.matchesAllowlist("OPENAI_API_KEY", allowlist, hostEnv), true);
        assert.equal(ConfigPolicy.matchesAllowlist("INTERNAL_GATEWAY_API_KEY", allowlist, hostEnv), false);
        assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_PROVIDERS_EFFORT", allowlist, hostEnv), true);
        assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_PROVIDERS_PROVIDER_INTERNAL_BASE_URL", allowlist, hostEnv), false);
        assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_PROVIDERS_PROVIDER_internal_BASE_URL", allowlist, hostEnv), false);
        assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_PROVIDERS_PROVIDER_INTERNAL_ADAPTER", allowlist, hostEnv), false);
        assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_BASEURL_fast", allowlist, hostEnv), true);
        assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_BASEURL_default", allowlist, hostEnv), false);
        assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_BASEURL_DEFAULT", allowlist, hostEnv), false);
        assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_BASEURL_Default", allowlist, hostEnv), false);
    }

    // 2. !credentials denies all catalog and custom provider credentials even alongside `*`.
    for (const raw of ["*,!credentials", "!credentials,*"]) {
        const hostEnv: NodeJS.ProcessEnv = {
            PLURNK_SERVICE_CLIENT_CONFIG: raw,
            PLURNK_PROVIDERS_PROVIDER_CUSTOM_API_KEY_ENV: "CUSTOM_SECRET_TOKEN",
        };
        const allowlist = ConfigPolicy.parseAllowlist(hostEnv);
        assert.equal(ConfigPolicy.isAllowlistWritable(allowlist), true);
        assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_MODEL", allowlist, hostEnv), true);
        assert.equal(ConfigPolicy.matchesAllowlist("OPENAI_API_KEY", allowlist, hostEnv), false);
        assert.equal(ConfigPolicy.matchesAllowlist("CUSTOM_SECRET_TOKEN", allowlist, hostEnv), false);
    }

    // 3. Deny-only lists and `!*` admit zero keys and report writable=false.
    for (const raw of ["!OPENAI_API_KEY,!PLURNK_PROVIDERS_*", "PLURNK_MODEL,!*"]) {
        const hostEnv: NodeJS.ProcessEnv = { PLURNK_SERVICE_CLIENT_CONFIG: raw };
        ConfigPolicy.validateAllowlist(hostEnv);
        const allowlist = ConfigPolicy.parseAllowlist(hostEnv);
        assert.equal(ConfigPolicy.isAllowlistWritable(allowlist), false, raw);
        assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_MODEL", allowlist, hostEnv), false, raw);
        assert.equal(ConfigPolicy.matchesAllowlist("OPENAI_API_KEY", allowlist, hostEnv), false, raw);
    }

    // 4. Malformed selectors fail validateAllowlist with ConfigurationError and fail closed on matchesAllowlist.
    for (const bad of ["!", "*,!", "!!OPENAI_API_KEY", "PLURNK_*_BAD", "none,PLURNK_MODEL", "!none"]) {
        const hostEnv: NodeJS.ProcessEnv = { PLURNK_SERVICE_CLIENT_CONFIG: bad };
        assert.throws(
            () => ConfigPolicy.validateAllowlist(hostEnv),
            (err: unknown) => err instanceof ConfigurationError && err.key === "PLURNK_SERVICE_CLIENT_CONFIG",
            `expected ConfigurationError for ${JSON.stringify(bad)}`,
        );
        const allowlist = ConfigPolicy.parseAllowlist(hostEnv);
        assert.equal(ConfigPolicy.isAllowlistWritable(allowlist), false, `fail-closed writable for ${bad}`);
        assert.equal(ConfigPolicy.matchesAllowlist("PLURNK_MODEL", allowlist, hostEnv), false, `fail-closed match for ${bad}`);
    }
});

test("{§operator-config-precedence} scope enforcement admits secrets (including explicit secret:true custom keys) at service and workspace scopes and restricts session keys to the session ring (#716)", () => {
    const env: NodeJS.ProcessEnv = {
        PLURNK_SERVICE_CLIENT_CONFIG: "PLURNK_MODEL,PLURNK_MODEL_CHILD,PLURNK_PERSONA,PLURNK_PROVIDERS_EFFORT,PLURNK_SERVICE_PROPOSALS,PLURNK_SERVICE_WAIT_SEC,PLURNK_SERVICE_FILES_ITEMS,credentials,!DENIED_CUSTOM_CRED",
    };

    const badName = ConfigPolicy.checkEditable("9INVALID", "service", env);
    assert.equal(badName.ok, false);
    if (!badName.ok) {
        assert.equal(badName.status, 400);
        assert.equal(badName.code, "config-key-invalid");
    }

    for (const secretScope of ["service", "workspace"] as const) {
        assert.deepEqual(ConfigPolicy.checkEditable("OPENAI_API_KEY", secretScope, env), { ok: true, secret: true });
        assert.deepEqual(ConfigPolicy.checkEditable("ACME_CUSTOM_CRED", secretScope, env, { secret: true }), { ok: true, secret: true });

        const unflaggedCustom = ConfigPolicy.checkEditable("ACME_CUSTOM_CRED", secretScope, env);
        assert.equal(unflaggedCustom.ok, false);
        if (!unflaggedCustom.ok) {
            assert.equal(unflaggedCustom.status, 403);
            assert.equal(unflaggedCustom.code, "config-not-allowed");
        }

        const deniedCustom = ConfigPolicy.checkEditable("DENIED_CUSTOM_CRED", secretScope, env, { secret: true });
        assert.equal(deniedCustom.ok, false);
        if (!deniedCustom.ok) {
            assert.equal(deniedCustom.status, 403);
            assert.equal(deniedCustom.code, "config-not-allowed");
        }
    }

    for (const sessSecret of [
        ConfigPolicy.checkEditable("OPENAI_API_KEY", "session", env),
        ConfigPolicy.checkEditable("ACME_CUSTOM_CRED", "session", env, { secret: true }),
    ]) {
        assert.equal(sessSecret.ok, false, "secret refused at session scope");
        if (!sessSecret.ok) {
            assert.equal(sessSecret.status, 400);
            assert.equal(sessSecret.code, "config-scope-unsupported");
        }
    }

    // PLURNK_SERVICE_* knobs cannot masquerade as explicit secrets.
    assert.deepEqual(ConfigPolicy.checkEditable("PLURNK_SERVICE_WAIT_SEC", "service", env, { secret: true }), { ok: true, secret: false });

    const svcDaemonOnly = ConfigPolicy.checkEditable("PLURNK_SERVICE_WAIT_SEC", "service", env);
    assert.deepEqual(svcDaemonOnly, { ok: true, secret: false });

    for (const innerScope of ["workspace", "session"] as const) {
        const rejected = ConfigPolicy.checkEditable("PLURNK_SERVICE_WAIT_SEC", innerScope, env);
        assert.equal(rejected.ok, false);
        if (!rejected.ok) {
            assert.equal(rejected.status, 400);
            assert.equal(rejected.code, "config-scope-unsupported");
        }
    }

    const wsAllowed = ConfigPolicy.checkEditable("PLURNK_SERVICE_FILES_ITEMS", "workspace", env);
    assert.deepEqual(wsAllowed, { ok: true, secret: false });
    assert.equal(ConfigPolicy.isWorkspaceKey("PLURNK_SERVICE_FILES_ITEMS"), true);
    assert.equal(ConfigPolicy.isWorkspaceKey("PLURNK_SERVICE_WAIT_SEC"), false);

    const sessWsOnly = ConfigPolicy.checkEditable("PLURNK_SERVICE_FILES_ITEMS", "session", env);
    assert.equal(sessWsOnly.ok, false);
    if (!sessWsOnly.ok) {
        assert.equal(sessWsOnly.status, 400);
        assert.equal(sessWsOnly.code, "config-scope-unsupported");
    }

    for (const sessKey of ["PLURNK_MODEL", "PLURNK_MODEL_CHILD", "PLURNK_PERSONA", "PLURNK_PROVIDERS_EFFORT", "PLURNK_SERVICE_PROPOSALS"]) {
        assert.equal(ConfigPolicy.isSessionKey(sessKey), true, sessKey);
        assert.deepEqual(ConfigPolicy.checkEditable(sessKey, "session", env), { ok: true, secret: false });
    }
});

test("{§operator-config-precedence} validateValue enforces typed constraints at write time", () => {
    const failsInvalid = (key: string, value: unknown): void => {
        assert.throws(
            () => ConfigPolicy.validateValue(key, value),
            (err: unknown) => err instanceof OperationFailureError
                && err.result.status === 400
                && err.result.problem?.type === "https://problems.plurnk.xyz/daemon/config/config-value-invalid",
            `expected config-value-invalid for ${key}=${JSON.stringify(value)}`,
        );
    };

    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_GIT_ALLOWED", "0"), "0");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_GIT_ALLOWED", "1"), "1");
    failsInvalid("PLURNK_SERVICE_GIT_ALLOWED", "true");

    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_FILE_CREATE_SCOPE", "root"), "root");
    failsInvalid("PLURNK_SERVICE_FILE_CREATE_SCOPE", "everything");

    assert.equal(ConfigPolicy.validateValue("PLURNK_PERSONA", ""), "");
    assert.equal(ConfigPolicy.validateValue("PLURNK_PERSONA", "assistant"), "assistant");
    assert.equal(ConfigPolicy.validateValue("PLURNK_PERSONA", "plurnk-help"), "plurnk-help");
    failsInvalid("PLURNK_PERSONA", "Bad_Name");
    failsInvalid("PLURNK_PERSONA", "with space");

    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_PROPOSALS", "accept"), "accept");
    failsInvalid("PLURNK_SERVICE_PROPOSALS", "auto");

    assert.equal(ConfigPolicy.validateValue("PLURNK_PROVIDERS_EFFORT", "high"), "high");
    failsInvalid("PLURNK_PROVIDERS_EFFORT", "turbo");

    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_EMISSION_HISTORY", "latest"), "latest");
    failsInvalid("PLURNK_SERVICE_EMISSION_HISTORY", "some");

    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_MAX_COMMANDS", "-1"), "-1");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_MAX_COMMANDS", "0"), "0");
    failsInvalid("PLURNK_SERVICE_MAX_COMMANDS", "-2");
    failsInvalid("PLURNK_SERVICE_MAX_COMMANDS", "1.5");

    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_OPTIMISTIC_WAIT_MS", "0"), "0");
    failsInvalid("PLURNK_SERVICE_OPTIMISTIC_WAIT_MS", "-1");

    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_WAIT_SEC", "30"), "30");
    failsInvalid("PLURNK_SERVICE_WAIT_SEC", "0");

    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_PROPOSAL_TIMEOUT_MS", ""), "");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_PROPOSAL_TIMEOUT_MS", "5000"), "5000");
    failsInvalid("PLURNK_SERVICE_PROPOSAL_TIMEOUT_MS", "0");
    failsInvalid("PLURNK_SERVICE_PROPOSAL_TIMEOUT_MS", "-5");

    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_BUDGET_PRESSURE", "80%"), "80%");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_BUDGET_PRESSURE", "100%"), "100%");
    failsInvalid("PLURNK_SERVICE_BUDGET_PRESSURE", "101%");
    failsInvalid("PLURNK_SERVICE_BUDGET_PRESSURE", "80");

    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_STORAGE_PRESSURE", "80%"), "80%");
    failsInvalid("PLURNK_SERVICE_STORAGE_PRESSURE", "101%");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_STORAGE_LARGEST_ITEMS", "0"), "0");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_STORAGE_LARGEST_ITEMS", "5"), "5");
    failsInvalid("PLURNK_SERVICE_STORAGE_LARGEST_ITEMS", "-1");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_NOTE_REASONING_TOKENS", "0"), "0");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_NOTE_REASONING_TOKENS", "1024"), "1024");
    failsInvalid("PLURNK_SERVICE_NOTE_REASONING_TOKENS", "-1");
    assert.equal(ConfigPolicy.isWorkspaceKey("PLURNK_SERVICE_NOTE_REASONING_TOKENS"), true);
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_TOOL_PARAM_CHARS", "0"), "0");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_TOOL_PARAM_CHARS", "512"), "512");
    failsInvalid("PLURNK_SERVICE_TOOL_PARAM_CHARS", "-1");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_MATCHING_TARGETS_MAX", "0"), "0");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_MATCHING_TARGETS_MAX", "8"), "8");
    failsInvalid("PLURNK_SERVICE_MATCHING_TARGETS_MAX", "-1");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES", "-1"), "-1");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES", "1048576"), "1048576");
    failsInvalid("PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES", "0");
    failsInvalid("PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES", "-2");

    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_HOST_EFFECT_BURST_MAX", "-1"), "-1");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_HOST_EFFECT_BURST_MAX", "5"), "5");
    failsInvalid("PLURNK_SERVICE_HOST_EFFECT_BURST_MAX", "0");
    failsInvalid("PLURNK_SERVICE_HOST_EFFECT_BURST_MAX", "-2");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC", "60"), "60");
    failsInvalid("PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC", "0");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC", "86400"), "86400");
    failsInvalid("PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC", "0");

    failsInvalid("PLURNK_MODEL", 42);
    failsInvalid("PLURNK_MODEL", "bad\0value");
    failsInvalid("PLURNK_MODEL", "bad\uD800surrogate");
});

test("{§operator-config-workspace-settings} composeCeiling strictly narrows ceiling keys and overrides ordinary keys", () => {
    // Boolean ceilings: 0 always wins.
    for (const key of ["PLURNK_SERVICE_GIT_ALLOWED", "PLURNK_MEMBERS_AUTO_ADD"]) {
        assert.equal(ConfigPolicy.isCeilingKey(key), true, `${key} is a ceiling key`);
        assert.equal(ConfigPolicy.composeCeiling(key, "1", "0"), "0");
        assert.equal(ConfigPolicy.composeCeiling(key, "0", "1"), "0");
        assert.equal(ConfigPolicy.composeCeiling(key, "1", "1"), "1");
        assert.equal(ConfigPolicy.composeCeiling(key, undefined, "1"), "1");
    }

    // Scope lattice: none < root < namespace.
    for (const key of ["PLURNK_SERVICE_FILE_CREATE_SCOPE"]) {
        assert.equal(ConfigPolicy.composeCeiling(key, "namespace", "root"), "root");
        assert.equal(ConfigPolicy.composeCeiling(key, "root", "namespace"), "root");
        assert.equal(ConfigPolicy.composeCeiling(key, "root", "none"), "none");
        assert.equal(ConfigPolicy.composeCeiling(key, "none", "namespace"), "none");
        assert.equal(ConfigPolicy.composeCeiling(key, "none", "root"), "none");
    }

    // Integer caps: -1 is unlimited, finite min wins.
    for (const key of ["PLURNK_SERVICE_MAX_COMMANDS", "PLURNK_SERVICE_MAX_TURNS", "PLURNK_SERVICE_READ_MAX_TOKENS", "PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES", "PLURNK_SERVICE_HOST_EFFECT_BURST_MAX"]) {
        assert.equal(ConfigPolicy.composeCeiling(key, "-1", "10"), "10");
        assert.equal(ConfigPolicy.composeCeiling(key, "10", "-1"), "10");
        assert.equal(ConfigPolicy.composeCeiling(key, "10", "5"), "5");
        assert.equal(ConfigPolicy.composeCeiling(key, "5", "10"), "5");
        if (key !== "PLURNK_SERVICE_READ_MAX_TOKENS" && key !== "PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES" && key !== "PLURNK_SERVICE_HOST_EFFECT_BURST_MAX") {
            assert.equal(ConfigPolicy.composeCeiling(key, "5", "0"), "0");
        }
        assert.equal(ConfigPolicy.composeCeiling(key, "-1", "-1"), "-1");
    }
    assert.equal(ConfigPolicy.checkEditable("PLURNK_SERVICE_READ_MAX_TOKENS", "service", process.env).ok, true);
    assert.equal(ConfigPolicy.checkEditable("PLURNK_SERVICE_READ_MAX_TOKENS", "workspace", process.env).ok, true);

    // Ordinary choice keys and malformed ceiling inputs fall back safely without throwing.
    assert.equal(ConfigPolicy.composeCeiling("PLURNK_SERVICE_FILE_CREATE_SCOPE", "root", "bogus"), "root");
    assert.equal(ConfigPolicy.composeCeiling("PLURNK_SERVICE_MAX_COMMANDS", "bogus", "5"), "5");
    assert.equal(ConfigPolicy.composeCeiling("PLURNK_SERVICE_MAX_COMMANDS", "5", "bogus"), "5");
    assert.equal(ConfigPolicy.composeCeiling("PLURNK_MODEL", "openai/gpt-4o", "anthropic/claude"), "anthropic/claude");
    assert.equal(ConfigPolicy.composeCeiling("PLURNK_SERVICE_FILES_ITEMS", "0", "25"), "25");
    assert.equal(ConfigPolicy.composeCeiling("PLURNK_SERVICE_PROPOSALS", "review", "accept"), "accept");
    assert.equal(ConfigPolicy.composeCeiling("PLURNK_SESSION_VISIBILITY", "workspace", "actor"), "actor");

    const envWithVis: NodeJS.ProcessEnv = { PLURNK_SERVICE_CLIENT_CONFIG: "PLURNK_SESSION_VISIBILITY" };
    for (const scope of ["service", "workspace", "session"] as const) {
        assert.equal(ConfigPolicy.checkEditable("PLURNK_SESSION_VISIBILITY", scope, envWithVis).ok, true, scope);
    }
    assert.equal(ConfigPolicy.validateValue("PLURNK_SESSION_VISIBILITY", "workspace"), "workspace");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SESSION_VISIBILITY", "actor"), "actor");
    assert.throws(
        () => ConfigPolicy.validateValue("PLURNK_SESSION_VISIBILITY", "private"),
        (err: unknown) => err instanceof OperationFailureError && err.result.status === 400,
    );

    const envWithActorsPolicy: NodeJS.ProcessEnv = { PLURNK_SERVICE_CLIENT_CONFIG: "PLURNK_ACTORS_POLICY" };
    assert.equal(ConfigPolicy.checkEditable("PLURNK_ACTORS_POLICY", "service", envWithActorsPolicy).ok, true);
    assert.equal(ConfigPolicy.checkEditable("PLURNK_ACTORS_POLICY", "workspace", envWithActorsPolicy).ok, true);
    assert.equal(ConfigPolicy.checkEditable("PLURNK_ACTORS_POLICY", "session", envWithActorsPolicy).ok, false);
    assert.equal(ConfigPolicy.validateValue("PLURNK_ACTORS_POLICY", ""), "");
    assert.equal(ConfigPolicy.validateValue("PLURNK_ACTORS_POLICY", "open"), "open");
    assert.equal(ConfigPolicy.validateValue("PLURNK_ACTORS_POLICY", "closed"), "closed");
    assert.throws(
        () => ConfigPolicy.validateValue("PLURNK_ACTORS_POLICY", "invite-only"),
        (err: unknown) => err instanceof OperationFailureError && err.result.status === 400,
    );

    const envWithRoots: NodeJS.ProcessEnv = { PLURNK_SERVICE_CLIENT_CONFIG: "PLURNK_SERVICE_ROOTS" };
    assert.equal(ConfigPolicy.isCeilingKey("PLURNK_SERVICE_ROOTS"), true);
    assert.equal(ConfigPolicy.isWorkspaceKey("PLURNK_SERVICE_ROOTS"), true);
    assert.equal(ConfigPolicy.checkEditable("PLURNK_SERVICE_ROOTS", "service", envWithRoots).ok, true);
    assert.equal(ConfigPolicy.checkEditable("PLURNK_SERVICE_ROOTS", "workspace", envWithRoots).ok, true);
    assert.equal(ConfigPolicy.checkEditable("PLURNK_SERVICE_ROOTS", "session", envWithRoots).ok, false);
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_ROOTS", "project"), "project");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_ROOTS", ""), "");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_ROOTS", "none"), "");
    assert.equal(ConfigPolicy.validateValue("PLURNK_SERVICE_ROOTS", "project,plurnk,global"), "project,plurnk,global");
    assert.throws(
        () => ConfigPolicy.validateValue("PLURNK_SERVICE_ROOTS", "none,project"),
        (err: unknown) => err instanceof OperationFailureError && err.result.status === 400,
    );
    assert.throws(
        () => ConfigPolicy.validateValue("PLURNK_SERVICE_ROOTS", "unknown"),
        (err: unknown) => err instanceof OperationFailureError && err.result.status === 400,
    );
    assert.equal(ConfigPolicy.composeCeiling("PLURNK_SERVICE_ROOTS", "project,plurnk,global", "project"), "project");
    assert.equal(ConfigPolicy.composeCeiling("PLURNK_SERVICE_ROOTS", "project", "project,plurnk,global"), "project");
    assert.equal(ConfigPolicy.composeCeiling("PLURNK_SERVICE_ROOTS", "project", "global"), "");
    assert.equal(ConfigPolicy.composeCeiling("PLURNK_SERVICE_ROOTS", undefined, "project"), "project");
    assert.equal(ConfigPolicy.composeCeiling("PLURNK_SERVICE_ROOTS", "project,plurnk", "bogus"), "project,plurnk");
});
