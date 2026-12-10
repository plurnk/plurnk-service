import assert from "node:assert/strict";
import test from "node:test";
import {
    NEUTRAL_IDENTITY_SCOPES,
    configuredCapabilityScopes,
    effectiveWorkspaceFileAccess,
    evaluatePrincipalCapabilities,
    hasConfiguredCapabilityScopes,
    isCapabilityNamespaceScope,
    isMalformedCapabilityScope,
    globalFilesAccessCeiling,
    hasAnyWorkspaceFileGrant,
    isAllowedFilesOnlyAcpAction,
    listGrantedWorkspaceFileCapabilities,
    parseCapabilityScope,
    requiredWorkspaceCapabilityForFileAction,
    satisfiesAnyCapabilityScope,
    satisfiesCapabilityScope,
} from "./Capabilities.ts";

test("{§credential-authority} {§http-admission} parseCapabilityScope classifies valid capability, neutral identity, and malformed namespace scopes", () => {
    assert.deepEqual(parseCapabilityScope("acp"), { kind: "acp", raw: "acp" });
    assert.deepEqual(parseCapabilityScope("files:read"), { kind: "files-all", raw: "files:read", access: "read" });
    assert.deepEqual(parseCapabilityScope("files:write"), { kind: "files-all", raw: "files:write", access: "write" });
    assert.deepEqual(parseCapabilityScope("files:read:12"), {
        kind: "files-workspace",
        raw: "files:read:12",
        access: "read",
        workspaceId: 12,
    });
    assert.deepEqual(parseCapabilityScope("files:write:99"), {
        kind: "files-workspace",
        raw: "files:write:99",
        access: "write",
        workspaceId: 99,
    });

    for (const neutral of [...NEUTRAL_IDENTITY_SCOPES, "custom:read", "read:files", ""]) {
        assert.deepEqual(parseCapabilityScope(neutral), { kind: "neutral", raw: neutral });
        assert.equal(isCapabilityNamespaceScope(neutral), false);
        assert.equal(isMalformedCapabilityScope(neutral), false);
    }

    const malformed = [
        "acp:read",
        "acp:1",
        "acp ",
        "files",
        "files:",
        "files:admin",
        "files:read:",
        "files:read:0",
        "files:read:01",
        "files:read:-1",
        "files:read:workspace-alpha",
        "files:write:12:extra",
        "files:read:12 extra",
    ];
    for (const bad of malformed) {
        assert.deepEqual(parseCapabilityScope(bad), { kind: "malformed", raw: bad });
        assert.equal(isCapabilityNamespaceScope(bad.trim().split(/\s+/u, 1)[0] ?? ""), true);
        assert.equal(isMalformedCapabilityScope(bad), true);
    }
});

test("{§credential-authority} {§http-admission} evaluatePrincipalCapabilities matrix handles absent, neutral, capability-narrowed, union, and fail-closed scopes", () => {
    assert.deepEqual(configuredCapabilityScopes(undefined), []);
    assert.deepEqual(configuredCapabilityScopes(["openid", "profile", "email"]), []);
    assert.equal(hasConfiguredCapabilityScopes(["openid", "profile", "email"]), false);
    assert.deepEqual(
        configuredCapabilityScopes(["openid", "acp", "files:read", "acp", "files:write:7"]),
        ["acp", "files:read", "files:write:7"],
    );
    assert.equal(hasConfiguredCapabilityScopes(["openid", "acp"]), true);

    // Knob unset (or only OIDC identity scopes advertised): absent/empty/identity-only tokens remain unrestricted.
    for (const scopes of [undefined, [], ["openid", "profile", "email", "offline_access"], ["custom:claim"]]) {
        const unsetResult = evaluatePrincipalCapabilities(scopes, { scopesSupported: ["openid", "profile", "email"] });
        assert.equal(unsetResult.ok, true);
        if (unsetResult.ok) {
            assert.equal(unsetResult.capabilities.fullAuthority, true);
            assert.equal(unsetResult.capabilities.acp, true);
            assert.equal(unsetResult.capabilities.hasRecognizedCapability, false);
            assert.equal(effectiveWorkspaceFileAccess(unsetResult.capabilities, 12), "write");
            assert.deepEqual(listGrantedWorkspaceFileCapabilities(unsetResult.capabilities, 12), ["files:read", "files:write"]);
            assert.equal(satisfiesCapabilityScope(unsetResult.capabilities, "acp"), true);
        }

        // Knob configured with capability scopes: tokens without a recognized capability fail closed.
        const configuredResult = evaluatePrincipalCapabilities(scopes, {
            scopesSupported: ["openid", "acp", "files:read"],
        });
        assert.deepEqual(configuredResult, {
            ok: false,
            reason: "missing-capability-scope",
            requiredScopes: ["acp", "files:read"],
        });
    }

    // Malformed capability-namespace scope always fails regardless of knob state.
    for (const scopesSupported of [["openid"], ["openid", "acp", "files:read"]]) {
        const badResult = evaluatePrincipalCapabilities(["openid", "files:read:workspace-alpha"], { scopesSupported });
        assert.equal(badResult.ok, false);
        if (!badResult.ok) {
            assert.equal(badResult.reason, "malformed-capability-scope");
            assert.deepEqual(badResult.malformedScopes, ["files:read:workspace-alpha"]);
        }
    }

    // Union composition across workspaces and write-implies-read.
    const mixed = evaluatePrincipalCapabilities(["openid", "files:write:12", "files:read:15"], {
        scopesSupported: ["acp", "files:read", "files:write"],
    });
    assert.equal(mixed.ok, true);
    if (mixed.ok) {
        assert.equal(mixed.capabilities.fullAuthority, false);
        assert.equal(mixed.capabilities.acp, false);
        assert.equal(mixed.capabilities.filesAll, "none");
        assert.equal(effectiveWorkspaceFileAccess(mixed.capabilities, 12), "write");
        assert.equal(effectiveWorkspaceFileAccess(mixed.capabilities, 15), "read");
        assert.equal(effectiveWorkspaceFileAccess(mixed.capabilities, 99), "none");
        assert.deepEqual(listGrantedWorkspaceFileCapabilities(mixed.capabilities, 12), ["files:read", "files:write"]);
        assert.deepEqual(listGrantedWorkspaceFileCapabilities(mixed.capabilities, 15), ["files:read"]);
        assert.deepEqual(listGrantedWorkspaceFileCapabilities(mixed.capabilities, 99), []);
        assert.equal(satisfiesCapabilityScope(mixed.capabilities, "acp"), false);
        assert.equal(satisfiesCapabilityScope(mixed.capabilities, "files:read:12"), true);
        assert.equal(satisfiesCapabilityScope(mixed.capabilities, "files:write:12"), true);
        assert.equal(satisfiesCapabilityScope(mixed.capabilities, "files:read:15"), true);
        assert.equal(satisfiesCapabilityScope(mixed.capabilities, "files:write:15"), false);
        assert.equal(satisfiesAnyCapabilityScope(mixed.capabilities, ["files:write:15", "files:read:15"]), true);
        assert.equal(satisfiesAnyCapabilityScope(mixed.capabilities, ["files:read:99", "acp"]), false);
    }

    // `acp` grants full authority even when paired with workspace-specific scopes.
    const full = evaluatePrincipalCapabilities(["files:read:12", "acp"], {
        scopesSupported: ["acp", "files:read"],
    });
    assert.equal(full.ok, true);
    if (full.ok) {
        assert.equal(full.capabilities.fullAuthority, true);
        assert.equal(effectiveWorkspaceFileAccess(full.capabilities, 99), "write");
        assert.equal(satisfiesCapabilityScope(full.capabilities, "acp"), true);
    }

    // Global files:read + files:write composition.
    const globalRo = evaluatePrincipalCapabilities(["files:read"], {});
    assert.equal(globalRo.ok, true);
    if (globalRo.ok) {
        assert.equal(globalRo.capabilities.fullAuthority, false);
        assert.equal(effectiveWorkspaceFileAccess(globalRo.capabilities, 1), "read");
        assert.equal(satisfiesCapabilityScope(globalRo.capabilities, "files:read:1"), true);
        assert.equal(satisfiesCapabilityScope(globalRo.capabilities, "files:write:1"), false);
    }
});

test("{§credential-authority} {§workspace-files} allowlist, global ceiling, and workspace grant helpers evaluate #1720 boundaries", () => {
    for (const allowed of [
        "workspace.list",
        "workspace.files.list",
        "workspace.files.read",
        "workspace.files.write",
        "workspace.files.move",
        "workspace.files.delete",
        "workspace.files.untrack",
    ]) {
        assert.equal(isAllowedFilesOnlyAcpAction(allowed), true);
    }
    for (const denied of [
        "ping",
        "discover",
        "workspace.create",
        "workspace.attach",
        "workspace.rename",
        "workspace.archive",
        "workspace.delete",
        "workspace.share",
        "workspace.sessions",
        "session.loops",
        "op.exec",
        "service.storage.status",
        "workspace.mcp.list",
    ]) {
        assert.equal(isAllowedFilesOnlyAcpAction(denied), false);
    }

    assert.equal(requiredWorkspaceCapabilityForFileAction("workspace.files.list"), "files:read");
    assert.equal(requiredWorkspaceCapabilityForFileAction("workspace.files.read"), "files:read");
    assert.equal(requiredWorkspaceCapabilityForFileAction("workspace.files.write"), "files:write");
    assert.equal(requiredWorkspaceCapabilityForFileAction("workspace.files.move"), "files:write");
    assert.equal(requiredWorkspaceCapabilityForFileAction("workspace.files.delete"), "files:write");
    assert.equal(requiredWorkspaceCapabilityForFileAction("workspace.files.untrack"), "files:write");
    assert.equal(requiredWorkspaceCapabilityForFileAction("workspace.list"), null);
    assert.equal(requiredWorkspaceCapabilityForFileAction("workspace.create"), null);

    const roWs = evaluatePrincipalCapabilities(["files:read:12"]);
    const rwWs = evaluatePrincipalCapabilities(["files:read:12", "files:write:15"]);
    const acpRes = evaluatePrincipalCapabilities(["acp"]);
    assert.equal(roWs.ok && rwWs.ok && acpRes.ok, true);
    if (roWs.ok && rwWs.ok && acpRes.ok) {
        assert.equal(globalFilesAccessCeiling(roWs.capabilities, "unrestricted"), "read");
        assert.equal(globalFilesAccessCeiling(roWs.capabilities, "confined"), "read");
        assert.equal(globalFilesAccessCeiling(roWs.capabilities, "none"), "none");
        assert.equal(globalFilesAccessCeiling(rwWs.capabilities, "confined"), "write");
        assert.equal(globalFilesAccessCeiling(rwWs.capabilities, "none"), "none");
        assert.equal(globalFilesAccessCeiling(acpRes.capabilities, "none"), "none");
        assert.equal(globalFilesAccessCeiling(acpRes.capabilities, "unrestricted"), "write");

        assert.equal(hasAnyWorkspaceFileGrant(roWs.capabilities, [12, 15]), true);
        assert.equal(hasAnyWorkspaceFileGrant(roWs.capabilities, [15, 99]), false);
        assert.equal(hasAnyWorkspaceFileGrant(acpRes.capabilities, []), true);

        // satisfiesCapabilityScope must fail closed for neutral or malformed required scopes (#1719)
        assert.equal(satisfiesCapabilityScope(acpRes.capabilities, "openid"), false);
        assert.equal(satisfiesCapabilityScope(acpRes.capabilities, "file:read"), false);
        assert.equal(satisfiesCapabilityScope(roWs.capabilities, "files:read:bad"), false);
    }

    // Uppercase namespace typos and whitespace-embedded capability tokens refuse as malformed rather than widening (#1719)
    for (const bad of ["ACP", "FILES:read", "FILES:read:12", "openid files:read:1", "foo acp:bad", "files:read:9007199254740992"]) {
        assert.equal(parseCapabilityScope(bad).kind, "malformed", bad);
        const ev = evaluatePrincipalCapabilities([bad], {});
        assert.equal(ev.ok, false, bad);
        if (!ev.ok) {
            assert.equal(ev.reason, "malformed-capability-scope", bad);
        }
    }
});
