import assert from "node:assert/strict";
import test from "node:test";
import {
    NEUTRAL_IDENTITY_SCOPES,
    attenuatePrincipalScopes,
    configuredCapabilityScopes,
    deriveWorkspaceSessionCapabilityScope,
    effectiveWorkspaceEntryAccess,
    effectiveWorkspaceFileAccess,
    effectiveWorkspaceScheduleAccess,
    evaluatePrincipalCapabilities,
    globalEntriesAccessCeiling,
    globalScheduleAccessCeiling,
    hasAnyActorAccess,
    hasAnySessionAccess,
    hasAnyWorkspaceEntryGrant,
    hasConfiguredCapabilityScopes,
    hasWorkspaceParticipantAccess,
    hasWorkspaceSessionAccess,
    intersectSessionCapabilityScopes,
    isCapabilityNamespaceScope,
    isMalformedCapabilityScope,
    isProtectedControlPlaneFilePath,
    isSessionCapabilitySubset,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    globalFilesAccessCeiling,
    hasAnyWorkspaceFileGrant,
    isAllowedFilesOnlyAcpAction,
    listGrantedWorkspaceCapabilities,
    listGrantedWorkspaceEntryCapabilities,
    listGrantedWorkspaceFileCapabilities,
    listGrantedWorkspaceScheduleCapabilities,
    normalizeSessionCapabilityScope,
    parseCapabilityScope,
    parseStoredSessionCapabilityScope,
    requiredWorkspaceCapabilityForFileAction,
    resolvePrincipalWorkspaceNames,
    satisfiesAnyCapabilityScope,
    satisfiesCapabilityScope,
    serializeSessionCapabilityScope,
    sessionAllowsAnyMcpToolOnServer,
    sessionAllowsEntries,
    sessionAllowsFiles,
    sessionAllowsHostExec,
    sessionAllowsMcpServer,
    sessionAllowsMcpTool,
    sessionAllowsNet,
    sessionAllowsSchedule,
    sessionScheduleAccess,
} from "./Capabilities.ts";

test("{§credential-authority} {§http-admission} parseCapabilityScope classifies valid capability, neutral identity, and malformed namespace scopes", () => {
    assert.deepEqual(parseCapabilityScope("acp"), { kind: "acp", raw: "acp" });
    assert.deepEqual(parseCapabilityScope("acp:1"), { kind: "acp-workspace", raw: "acp:1", workspaceId: 1 });
    assert.deepEqual(parseCapabilityScope("acp:gookie"), {
        kind: "acp-workspace-name",
        raw: "acp:gookie",
        workspaceName: "gookie",
    });
    assert.deepEqual(parseCapabilityScope("acp:team/alpha"), {
        kind: "acp-workspace-name",
        raw: "acp:team/alpha",
        workspaceName: "team/alpha",
    });
    assert.deepEqual(parseCapabilityScope("session"), { kind: "session-all", raw: "session" });
    assert.deepEqual(parseCapabilityScope("session:7"), { kind: "session-workspace", raw: "session:7", workspaceId: 7 });
    assert.deepEqual(parseCapabilityScope("session:gookie"), {
        kind: "session-workspace-name",
        raw: "session:gookie",
        workspaceName: "gookie",
    });
    assert.deepEqual(parseCapabilityScope("actor"), { kind: "actor-all", raw: "actor" });
    assert.deepEqual(parseCapabilityScope("actor:12"), { kind: "actor-workspace", raw: "actor:12", workspaceId: 12 });
    assert.deepEqual(parseCapabilityScope("actor:gookie"), {
        kind: "actor-workspace-name",
        raw: "actor:gookie",
        workspaceName: "gookie",
    });
    assert.deepEqual(parseCapabilityScope("exec"), { kind: "exec-all", raw: "exec" });
    assert.deepEqual(parseCapabilityScope("exec:sh"), { kind: "exec-runtime", raw: "exec:sh", runtime: "sh" });
    assert.deepEqual(parseCapabilityScope("exec:python3"), { kind: "exec-runtime", raw: "exec:python3", runtime: "python3" });
    assert.deepEqual(parseCapabilityScope("mcp"), { kind: "mcp-all", raw: "mcp" });
    assert.deepEqual(parseCapabilityScope("mcp:github"), { kind: "mcp-server", raw: "mcp:github", server: "github" });
    assert.deepEqual(parseCapabilityScope("mcp:github:issues/list"), {
        kind: "mcp-tool",
        raw: "mcp:github:issues/list",
        server: "github",
        tool: "issues/list",
    });
    assert.deepEqual(parseCapabilityScope("net"), { kind: "net", raw: "net", access: "write" });
    assert.deepEqual(parseCapabilityScope("net:read"), { kind: "net", raw: "net:read", access: "read" });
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
    assert.deepEqual(parseCapabilityScope("files:read:workspace-alpha"), {
        kind: "files-workspace-name",
        raw: "files:read:workspace-alpha",
        access: "read",
        workspaceName: "workspace-alpha",
    });
    assert.deepEqual(parseCapabilityScope("files:write:team/alpha"), {
        kind: "files-workspace-name",
        raw: "files:write:team/alpha",
        access: "write",
        workspaceName: "team/alpha",
    });
    assert.deepEqual(parseCapabilityScope("schedule:read"), {
        kind: "schedule-all",
        raw: "schedule:read",
        access: "read",
    });
    assert.deepEqual(parseCapabilityScope("schedule:write"), {
        kind: "schedule-all",
        raw: "schedule:write",
        access: "write",
    });
    assert.deepEqual(parseCapabilityScope("schedule:read:12"), {
        kind: "schedule-workspace",
        raw: "schedule:read:12",
        access: "read",
        workspaceId: 12,
    });
    assert.deepEqual(parseCapabilityScope("schedule:write:team/alpha"), {
        kind: "schedule-workspace-name",
        raw: "schedule:write:team/alpha",
        access: "write",
        workspaceName: "team/alpha",
    });

    for (const neutral of [...NEUTRAL_IDENTITY_SCOPES, "custom:read", "read:files", ""]) {
        assert.deepEqual(parseCapabilityScope(neutral), { kind: "neutral", raw: neutral });
        assert.equal(isCapabilityNamespaceScope(neutral), false);
        assert.equal(isMalformedCapabilityScope(neutral), false);
    }

    const malformed = [
        "acp:",
        "acp:0",
        "acp:01",
        "acp:-1",
        "acp:+1",
        "acp:9007199254740992",
        "acp:.",
        "acp:..",
        "acp:/alpha",
        "acp:alpha/",
        "acp:team//alpha",
        "acp:team/../alpha",
        'acp:alpha"beta',
        "acp:alpha\\beta",
        "acp:1:extra",
        "acp ",
        "session:",
        "session:0",
        "session:01",
        "session:-1",
        "session:+1",
        "session:.",
        "session:..",
        "session:/alpha",
        "session:1:extra",
        "actor:",
        "actor:0",
        "actor:01",
        "actor:-1",
        "actor:+1",
        "actor:9007199254740992",
        "actor:.",
        "actor:..",
        "actor:/gookie",
        "actor:gookie/",
        "actor:team//gookie",
        "actor:gookie:extra",
        "ACTOR",
        "ACTOR:gookie",
        "exec:",
        "exec:bash",
        "exec:sh:extra",
        "mcp:",
        "mcp:plurnk",
        "mcp:BadUpper",
        "mcp:github:",
        "mcp:github:a:b",
        "net:",
        "net:admin",
        "net:read:1",
        "files",
        "files:",
        "files:admin",
        "files:read:",
        "files:read:0",
        "files:read:01",
        "files:read:-1",
        "files:read:+1",
        "files:read:.",
        "files:read:..",
        "files:read:/workspace-alpha",
        "files:read:workspace-alpha/",
        "files:read:team//alpha",
        "files:write:12:extra",
        "files:read:12 extra",
        "schedule",
        "schedule:",
        "schedule:admin",
        "schedule:read:",
        "schedule:read:0",
        "schedule:read:01",
        "schedule:read:-1",
        "schedule:write:/gookie",
        "schedule:write:12:extra",
        "SCHEDULE:read",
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
        const badResult = evaluatePrincipalCapabilities(["openid", "files:read:0"], { scopesSupported });
        assert.equal(badResult.ok, false);
        if (!badResult.ok) {
            assert.equal(badResult.reason, "malformed-capability-scope");
            assert.deepEqual(badResult.malformedScopes, ["files:read:0"]);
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
        assert.equal(satisfiesCapabilityScope(roWs.capabilities, "files:read:0"), false);
    }

    // Uppercase namespace typos and whitespace-embedded capability tokens refuse as malformed rather than widening (#1719)
    for (const bad of ["ACP", "FILES:read", "FILES:read:12", "EXEC:sh", "MCP:github", "NET:read", "SESSION:1", "openid files:read:1", "foo acp:bad", "files:read:9007199254740992"]) {
        assert.equal(parseCapabilityScope(bad).kind, "malformed", bad);
        const ev = evaluatePrincipalCapabilities([bad], {});
        assert.equal(ev.ok, false, bad);
        if (!ev.ok) {
            assert.equal(ev.reason, "malformed-capability-scope", bad);
        }
    }
});

test("{§session-capability-scope} {§credential-authority} session capability semilattice normalizes, meets, orders, and projects inbound workspace ceilings (#1726)", () => {
    assert.deepEqual(normalizeSessionCapabilityScope(null), { ok: true, scope: null });
    assert.deepEqual(normalizeSessionCapabilityScope(undefined), { ok: true, scope: null });
    assert.deepEqual(normalizeSessionCapabilityScope(["acp", "files:read"]), { ok: true, scope: null });
    assert.deepEqual(normalizeSessionCapabilityScope([]), { ok: true, scope: [] });
    assert.deepEqual(normalizeSessionCapabilityScope(["session"]), { ok: true, scope: [] });
    assert.deepEqual(
        normalizeSessionCapabilityScope([
            "files:read",
            "files:write",
            "exec:python3",
            "exec",
            "mcp:github:list_issues",
            "mcp:github",
            "mcp:linear:create_issue",
            "net:read",
        ]),
        {
            ok: true,
            scope: ["exec", "files:write", "mcp:github", "mcp:linear:create_issue", "net:read"],
        },
    );
    assert.deepEqual(normalizeSessionCapabilityScope(["files:read:1", "openid"]), {
        ok: false,
        malformedScopes: ["files:read:1", "openid"],
    });

    // Storage round-trip
    assert.equal(serializeSessionCapabilityScope(null), null);
    assert.equal(parseStoredSessionCapabilityScope(null), null);
    const serialized = serializeSessionCapabilityScope(["mcp:github:list_issues", "files:read"]);
    assert.equal(serialized, '["files:read","mcp:github:list_issues"]');
    assert.deepEqual(parseStoredSessionCapabilityScope(serialized), ["files:read", "mcp:github:list_issues"]);

    // Semilattice meet (a ⊓ b) & subset order (child ⊆ parent)
    const top = null;
    const parent = ["exec:python3", "exec:sh", "files:write", "mcp:github", "mcp:linear:list", "net"];
    const child = ["exec:python3", "files:read", "mcp:github:issues", "net:read"];
    const hermetic: readonly string[] = [];

    assert.equal(isSessionCapabilitySubset(parent, top), true);
    assert.equal(isSessionCapabilitySubset(top, parent), false);
    assert.equal(isSessionCapabilitySubset(child, parent), true);
    assert.equal(isSessionCapabilitySubset(parent, child), false);
    assert.equal(isSessionCapabilitySubset(hermetic, child), true);
    assert.equal(isSessionCapabilitySubset(["exec:js"], parent), false);
    assert.equal(isSessionCapabilitySubset(["mcp:linear:delete"], parent), false);

    assert.deepEqual(
        intersectSessionCapabilityScopes(
            ["exec", "files:write", "mcp:github", "net"],
            ["exec:python3", "files:read", "mcp:github:list_issues", "mcp:stripe", "net:read"],
        ),
        ["exec:python3", "files:read", "mcp:github:list_issues", "net:read"],
    );

    // Enforcement predicates on `child`
    assert.equal(sessionAllowsFiles(child, "read"), true);
    assert.equal(sessionAllowsFiles(child, "write"), false);
    assert.equal(sessionAllowsHostExec(child, "python3"), true);
    assert.equal(sessionAllowsHostExec(child, "sh"), false);
    assert.equal(sessionAllowsMcpServer(child, "github"), false);
    assert.equal(sessionAllowsAnyMcpToolOnServer(child, "github"), true);
    assert.equal(sessionAllowsAnyMcpToolOnServer(child, "stripe"), false);
    assert.equal(sessionAllowsMcpTool(child, "github", "issues"), true);
    assert.equal(sessionAllowsMcpTool(child, "github", "secrets"), false);
    assert.equal(sessionAllowsNet(child, "read"), true);
    assert.equal(sessionAllowsNet(child, "write"), false);

    // Inbound principal -> workspace session ceiling projection
    const passiveRo = evaluatePrincipalCapabilities(["files:read:1"]);
    const wagAttenuated = evaluatePrincipalCapabilities(["session:1", "files:read:1", "mcp:github:list_issues", "net:read"]);
    const wsAdmin = evaluatePrincipalCapabilities(["acp:1"]);
    assert.ok(passiveRo.ok && wagAttenuated.ok && wsAdmin.ok);
    assert.equal(hasAnySessionAccess(passiveRo.capabilities), false);
    assert.deepEqual(deriveWorkspaceSessionCapabilityScope(passiveRo.capabilities, 1), { allowed: false });

    assert.equal(hasAnySessionAccess(wagAttenuated.capabilities), true);
    assert.equal(hasWorkspaceSessionAccess(wagAttenuated.capabilities, 1), true);
    assert.equal(hasWorkspaceSessionAccess(wagAttenuated.capabilities, 2), false);
    assert.deepEqual(deriveWorkspaceSessionCapabilityScope(wagAttenuated.capabilities, 1), {
        allowed: true,
        scope: ["files:read", "mcp:github:list_issues", "net:read"],
    });
    assert.deepEqual(deriveWorkspaceSessionCapabilityScope(wagAttenuated.capabilities, 2), { allowed: false });

    assert.equal(isWorkspaceFullAuthority(wsAdmin.capabilities, 1), true);
    assert.equal(isWorkspaceFullAuthority(wsAdmin.capabilities, 2), false);
    assert.deepEqual(deriveWorkspaceSessionCapabilityScope(wsAdmin.capabilities, 1), { allowed: true, scope: null });
    assert.deepEqual(deriveWorkspaceSessionCapabilityScope(wsAdmin.capabilities, 2), { allowed: false });
});

test("{§session-capability-scope} {§credential-authority} symbolic workspace names (#689) and 3-role Steward/Driver/Participant tenancy (#695) compose across targets and resolution", () => {
    const workspaces = [
        { id: 12, name: "gookie" },
        { id: 15, name: "team/alpha" },
        { id: 99, name: "other" },
    ] as const;

    const stewardNamed = evaluatePrincipalCapabilities(["acp:gookie"]);
    const driverNamed = evaluatePrincipalCapabilities(["session:gookie", "files:read:gookie", "mcp:github"]);
    const actorNamed = evaluatePrincipalCapabilities(["actor:gookie"]);
    const actorGlobal = evaluatePrincipalCapabilities(["actor"]);
    const mixedFiles = evaluatePrincipalCapabilities(["files:read:12", "files:write:gookie", "files:read:team/alpha"]);
    assert.ok(stewardNamed.ok && driverNamed.ok && actorNamed.ok && actorGlobal.ok && mixedFiles.ok);

    // Steward (`acp:gookie`)
    assert.equal(hasAnySessionAccess(stewardNamed.capabilities), true);
    assert.equal(hasAnyActorAccess(stewardNamed.capabilities), false);
    assert.equal(isWorkspaceFullAuthority(stewardNamed.capabilities, 12), false);
    assert.equal(isWorkspaceFullAuthority(stewardNamed.capabilities, 12, "gookie"), true);
    assert.equal(isWorkspaceFullAuthority(stewardNamed.capabilities, { id: 12, name: "gookie" }), true);
    assert.equal(isWorkspaceFullAuthority(stewardNamed.capabilities, { name: "gookie" }), true);
    assert.equal(hasWorkspaceSessionAccess(stewardNamed.capabilities, { id: 12, name: "gookie" }), true);
    assert.equal(hasWorkspaceParticipantAccess(stewardNamed.capabilities, { id: 12, name: "gookie" }), true);
    assert.equal(isWorkspaceActorOnlyPrincipal(stewardNamed.capabilities, { id: 12, name: "gookie" }), false);
    assert.equal(globalFilesAccessCeiling(stewardNamed.capabilities, "confined"), "write");
    assert.deepEqual(deriveWorkspaceSessionCapabilityScope(stewardNamed.capabilities, { id: 12, name: "gookie" }), {
        allowed: true,
        scope: null,
    });
    assert.equal(satisfiesCapabilityScope(stewardNamed.capabilities, "acp:gookie"), true);
    assert.equal(satisfiesCapabilityScope(stewardNamed.capabilities, "session:gookie"), true);
    assert.equal(satisfiesCapabilityScope(stewardNamed.capabilities, "actor:gookie"), true);
    assert.equal(satisfiesCapabilityScope(stewardNamed.capabilities, "files:write:gookie"), true);
    assert.equal(satisfiesCapabilityScope(stewardNamed.capabilities, "acp:12"), false);
    assert.equal(satisfiesCapabilityScope(stewardNamed.capabilities, "acp:12", workspaces), true);

    // Driver (`session:gookie`)
    assert.equal(hasAnySessionAccess(driverNamed.capabilities), true);
    assert.equal(hasAnyActorAccess(driverNamed.capabilities), false);
    assert.equal(isWorkspaceFullAuthority(driverNamed.capabilities, { id: 12, name: "gookie" }), false);
    assert.equal(hasWorkspaceSessionAccess(driverNamed.capabilities, { id: 12, name: "gookie" }), true);
    assert.equal(hasWorkspaceParticipantAccess(driverNamed.capabilities, { id: 12, name: "gookie" }), true);
    assert.equal(isWorkspaceActorOnlyPrincipal(driverNamed.capabilities, { id: 12, name: "gookie" }), false);
    assert.deepEqual(deriveWorkspaceSessionCapabilityScope(driverNamed.capabilities, 12, "gookie"), {
        allowed: true,
        scope: ["files:read", "mcp:github"],
    });
    assert.equal(satisfiesCapabilityScope(driverNamed.capabilities, "session:12", workspaces), true);
    assert.equal(satisfiesCapabilityScope(driverNamed.capabilities, "actor:12", workspaces), true);
    assert.equal(satisfiesCapabilityScope(driverNamed.capabilities, "acp:gookie", workspaces), false);

    // Participant (`actor:gookie` and global `actor`)
    assert.equal(hasAnySessionAccess(actorNamed.capabilities), false);
    assert.equal(hasAnyActorAccess(actorNamed.capabilities), true);
    assert.equal(isWorkspaceFullAuthority(actorNamed.capabilities, { id: 12, name: "gookie" }), false);
    assert.equal(hasWorkspaceSessionAccess(actorNamed.capabilities, { id: 12, name: "gookie" }), false);
    assert.equal(hasWorkspaceParticipantAccess(actorNamed.capabilities, { id: 12, name: "gookie" }), true);
    assert.equal(hasWorkspaceParticipantAccess(actorNamed.capabilities, { id: 15, name: "team/alpha" }), false);
    assert.equal(isWorkspaceActorOnlyPrincipal(actorNamed.capabilities, { id: 12, name: "gookie" }), true);
    assert.equal(isWorkspaceActorOnlyPrincipal(actorNamed.capabilities, { id: 15, name: "team/alpha" }), false);
    assert.deepEqual(deriveWorkspaceSessionCapabilityScope(actorNamed.capabilities, { id: 12, name: "gookie" }), {
        allowed: false,
    });
    assert.equal(satisfiesCapabilityScope(actorNamed.capabilities, "actor:gookie"), true);
    assert.equal(satisfiesCapabilityScope(actorNamed.capabilities, "actor:12", workspaces), true);
    assert.equal(satisfiesCapabilityScope(actorNamed.capabilities, "session:gookie", workspaces), false);
    assert.equal(satisfiesCapabilityScope(actorNamed.capabilities, "actor"), false);

    assert.equal(hasAnyActorAccess(actorGlobal.capabilities), true);
    assert.equal(hasAnySessionAccess(actorGlobal.capabilities), false);
    assert.equal(hasWorkspaceParticipantAccess(actorGlobal.capabilities, 99), true);
    assert.equal(isWorkspaceActorOnlyPrincipal(actorGlobal.capabilities, 99), true);
    assert.equal(satisfiesCapabilityScope(actorGlobal.capabilities, "actor"), true);
    assert.equal(satisfiesCapabilityScope(actorGlobal.capabilities, "actor:99"), true);

    // Union file grants & resolvePrincipalWorkspaceNames projection
    assert.equal(effectiveWorkspaceFileAccess(mixedFiles.capabilities, 12), "read");
    assert.equal(effectiveWorkspaceFileAccess(mixedFiles.capabilities, 12, "gookie"), "write");
    assert.equal(globalFilesAccessCeiling(mixedFiles.capabilities, "confined"), "write");
    assert.equal(hasAnyWorkspaceFileGrant(mixedFiles.capabilities, [{ id: 15, name: "team/alpha" }]), true);
    assert.equal(hasAnyWorkspaceFileGrant(mixedFiles.capabilities, [{ id: 99, name: "other" }]), false);

    const resolvedSteward = resolvePrincipalWorkspaceNames(stewardNamed.capabilities, workspaces);
    const resolvedActor = resolvePrincipalWorkspaceNames(actorNamed.capabilities, workspaces);
    const resolvedFiles = resolvePrincipalWorkspaceNames(mixedFiles.capabilities, workspaces);
    assert.equal(isWorkspaceFullAuthority(resolvedSteward, 12), true);
    assert.equal(isWorkspaceActorOnlyPrincipal(resolvedActor, 12), true);
    assert.equal(effectiveWorkspaceFileAccess(resolvedFiles, 12), "write");
    assert.deepEqual(listGrantedWorkspaceFileCapabilities(resolvedFiles, 12), ["files:read", "files:write"]);
    assert.deepEqual(listGrantedWorkspaceFileCapabilities(resolvedFiles, 15), ["files:read"]);

    // Session capability ceilings reject actor* and *-workspace-name tokens
    assert.deepEqual(
        normalizeSessionCapabilityScope([
            "acp:gookie",
            "session:gookie",
            "actor",
            "actor:12",
            "actor:gookie",
            "files:read:gookie",
            "schedule:write:gookie",
        ]),
        {
            ok: false,
            malformedScopes: [
                "acp:gookie",
                "session:gookie",
                "actor",
                "actor:12",
                "actor:gookie",
                "files:read:gookie",
                "schedule:write:gookie",
            ],
        },
    );

    // Narrow schedule:read / schedule:write capability composition across principal and session scopes (#698)
    const schedulePrincipal = evaluatePrincipalCapabilities([
        "session:gookie",
        "schedule:read:12",
        "schedule:write:gookie",
        "schedule:read:team/alpha",
    ]);
    assert.ok(schedulePrincipal.ok);
    assert.equal(effectiveWorkspaceScheduleAccess(schedulePrincipal.capabilities, 12), "read");
    assert.equal(effectiveWorkspaceScheduleAccess(schedulePrincipal.capabilities, 12, "gookie"), "write");
    assert.equal(effectiveWorkspaceScheduleAccess(schedulePrincipal.capabilities, { id: 15, name: "team/alpha" }), "read");
    assert.equal(effectiveWorkspaceScheduleAccess(schedulePrincipal.capabilities, 99), "none");
    const resolvedSchedule = resolvePrincipalWorkspaceNames(schedulePrincipal.capabilities, workspaces);
    assert.deepEqual(listGrantedWorkspaceScheduleCapabilities(resolvedSchedule, 12), ["schedule:read", "schedule:write"]);
    assert.deepEqual(listGrantedWorkspaceScheduleCapabilities(resolvedSchedule, 15), ["schedule:read"]);
    assert.deepEqual(listGrantedWorkspaceScheduleCapabilities(resolvedSchedule, 99), []);
    assert.equal(satisfiesCapabilityScope(schedulePrincipal.capabilities, "schedule:write:12", workspaces), true);
    assert.equal(satisfiesCapabilityScope(schedulePrincipal.capabilities, "schedule:read:15", workspaces), true);
    assert.equal(satisfiesCapabilityScope(schedulePrincipal.capabilities, "schedule:write:15", workspaces), false);
    assert.deepEqual(deriveWorkspaceSessionCapabilityScope(schedulePrincipal.capabilities, 12, "gookie"), {
        allowed: true,
        scope: ["schedule:write"],
    });
    assert.deepEqual(
        intersectSessionCapabilityScopes(["files:write", "schedule:write"], ["files:read", "schedule:read"]),
        ["files:read", "schedule:read"],
    );
    assert.equal(sessionScheduleAccess(["schedule:read"]), "read");
    assert.equal(sessionAllowsSchedule(["schedule:read"], "read"), true);
    assert.equal(sessionAllowsSchedule(["schedule:read"], "write"), false);
    assert.equal(sessionAllowsSchedule(["schedule:write"], "write"), true);
    assert.equal(sessionAllowsSchedule(null, "write"), true);
    assert.equal(globalScheduleAccessCeiling(schedulePrincipal.capabilities), "write");

    // Per-workspace full capability projection across roles
    assert.deepEqual(listGrantedWorkspaceCapabilities(resolvedSteward, 12), [
        "acp",
        "session",
        "actor",
        "files:read",
        "files:write",
        "schedule:read",
        "schedule:write",
    ]);
    assert.deepEqual(listGrantedWorkspaceCapabilities(resolvedSteward, 12, { fileAccess: "none" }), [
        "acp",
        "session",
        "actor",
        "schedule:read",
        "schedule:write",
    ]);
    assert.deepEqual(listGrantedWorkspaceCapabilities(resolvedActor, 12), ["actor"]);
    assert.deepEqual(listGrantedWorkspaceCapabilities(resolvedSchedule, 12), [
        "session",
        "actor",
        "schedule:read",
        "schedule:write",
    ]);
    assert.deepEqual(listGrantedWorkspaceCapabilities(resolvedSchedule, 15), ["schedule:read"]);
});

test("{§credential-authority} {§http-admission} {§session-capability-scope} attenuatePrincipalScopes enforces monotonic narrowing and rejects malformed, neutral, or escalating masks", () => {
    const full = evaluatePrincipalCapabilities(undefined);
    assert.ok(full.ok);

    const narrowed = attenuatePrincipalScopes(full.capabilities, "files:read:alpha, schedule:write:alpha");
    assert.equal(narrowed.ok, true);
    if (narrowed.ok) {
        assert.deepEqual(narrowed.scopes, ["files:read:alpha", "schedule:write:alpha"]);
        assert.equal(narrowed.capabilities.fullAuthority, false);
        assert.equal(narrowed.capabilities.acp, false);
        assert.equal(effectiveWorkspaceFileAccess(narrowed.capabilities, { name: "alpha" }), "read");
        assert.equal(effectiveWorkspaceScheduleAccess(narrowed.capabilities, { name: "alpha" }), "write");
    }

    const wsAdmin = evaluatePrincipalCapabilities(["acp:alpha"]);
    assert.ok(wsAdmin.ok);
    const wsNarrowed = attenuatePrincipalScopes(wsAdmin.capabilities, ["session:alpha", "files:write:alpha"]);
    assert.equal(wsNarrowed.ok, true);
    if (wsNarrowed.ok) {
        assert.deepEqual(wsNarrowed.scopes, ["session:alpha", "files:write:alpha"]);
        assert.equal(isWorkspaceFullAuthority(wsNarrowed.capabilities, { name: "alpha" }), false);
        assert.equal(hasWorkspaceSessionAccess(wsNarrowed.capabilities, { name: "alpha" }), true);
        assert.equal(effectiveWorkspaceFileAccess(wsNarrowed.capabilities, { name: "alpha" }), "write");
    }

    for (const bad of ["", "   ", "openid", "openid profile", "files:read:0", "acp:"]) {
        const res = attenuatePrincipalScopes(full.capabilities, bad);
        assert.equal(res.ok, false, bad);
        if (!res.ok) {
            assert.equal(res.reason, "malformed-capability-scope", bad);
        }
    }

    const readOnly = evaluatePrincipalCapabilities(["files:read:alpha"]);
    assert.ok(readOnly.ok);
    for (const [mask, expectedExceeded] of [
        ["files:write:alpha", ["files:write:alpha"]],
        ["acp", ["acp"]],
        ["files:read:alpha session:alpha", ["session:alpha"]],
        ["files:read:beta", ["files:read:beta"]],
    ] as const) {
        const res = attenuatePrincipalScopes(readOnly.capabilities, mask);
        assert.deepEqual(res, {
            ok: false,
            reason: "capability-attenuation-exceeded",
            exceededScopes: expectedExceeded,
        });
    }
});

test("{§session-capability-scope} {§credential-authority} {§workspace-files} entries:read/entries:write sub-lattice and isProtectedControlPlaneFilePath (#1799)", () => {
    // 1. All 6 canonical (files, entries) session states normalize, meet, and order cleanly.
    const states: ReadonlyArray<{
        readonly input: readonly string[];
        readonly canonical: readonly string[];
        readonly filesRead: boolean;
        readonly filesWrite: boolean;
        readonly entriesRead: boolean;
        readonly entriesWrite: boolean;
    }> = [
        { input: [], canonical: [], filesRead: false, filesWrite: false, entriesRead: false, entriesWrite: false },
        { input: ["entries:read"], canonical: ["entries:read"], filesRead: false, filesWrite: false, entriesRead: true, entriesWrite: false },
        { input: ["entries:read", "entries:write"], canonical: ["entries:write"], filesRead: false, filesWrite: false, entriesRead: true, entriesWrite: true },
        { input: ["files:read", "entries:read"], canonical: ["files:read"], filesRead: true, filesWrite: false, entriesRead: true, entriesWrite: false },
        { input: ["files:read", "entries:write"], canonical: ["entries:write", "files:read"], filesRead: true, filesWrite: false, entriesRead: true, entriesWrite: true },
        { input: ["files:write", "entries:write"], canonical: ["files:write"], filesRead: true, filesWrite: true, entriesRead: true, entriesWrite: true },
    ];

    for (const s of states) {
        const norm = normalizeSessionCapabilityScope(s.input);
        assert.deepEqual(norm, { ok: true, scope: s.canonical });
        assert.equal(sessionAllowsFiles(s.canonical, "read"), s.filesRead);
        assert.equal(sessionAllowsFiles(s.canonical, "write"), s.filesWrite);
        assert.equal(sessionAllowsEntries(s.canonical, "read"), s.entriesRead);
        assert.equal(sessionAllowsEntries(s.canonical, "write"), s.entriesWrite);
    }

    // Crucial non-linear lattice meet: files:read ⊓ entries:write = entries:read!
    assert.deepEqual(
        intersectSessionCapabilityScopes(["files:read"], ["entries:write"]),
        ["entries:read"],
    );
    assert.deepEqual(
        intersectSessionCapabilityScopes(["files:write"], ["entries:write", "files:read"]),
        ["entries:write", "files:read"],
    );
    assert.equal(isSessionCapabilitySubset(["entries:read"], ["files:read"]), true);
    assert.equal(isSessionCapabilitySubset(["entries:write"], ["files:read"]), false);
    assert.equal(isSessionCapabilitySubset(["entries:write"], ["files:write"]), true);
    assert.equal(isSessionCapabilitySubset(["entries:write", "files:read"], ["files:write"]), true);
    assert.equal(isSessionCapabilitySubset(["files:read"], ["entries:write"]), false);

    // 2. Principal-level entries:* tokens, workspace resolution, Plurnk-Assume-Scope attenuation, and session ceiling projection.
    const workspaces = [{ id: 12, name: "funishments" }] as const;
    const entriesOnly = evaluatePrincipalCapabilities(["session:funishments", "entries:write:funishments", "mcp:coach"]);
    assert.ok(entriesOnly.ok);
    assert.equal(effectiveWorkspaceFileAccess(entriesOnly.capabilities, 12, "funishments"), "none");
    assert.equal(effectiveWorkspaceEntryAccess(entriesOnly.capabilities, 12, "funishments"), "write");
    assert.equal(globalEntriesAccessCeiling(entriesOnly.capabilities), "write");
    assert.equal(hasAnyWorkspaceEntryGrant(entriesOnly.capabilities, workspaces), true);
    assert.deepEqual(listGrantedWorkspaceEntryCapabilities(entriesOnly.capabilities, 12, "funishments"), [
        "entries:read",
        "entries:write",
    ]);
    assert.equal(satisfiesCapabilityScope(entriesOnly.capabilities, "entries:read:12", workspaces), true);
    assert.equal(satisfiesCapabilityScope(entriesOnly.capabilities, "entries:write:12", workspaces), true);
    assert.equal(satisfiesCapabilityScope(entriesOnly.capabilities, "files:read:12", workspaces), false);
    assert.deepEqual(deriveWorkspaceSessionCapabilityScope(entriesOnly.capabilities, 12, "funishments"), {
        allowed: true,
        scope: ["entries:write", "mcp:coach"],
    });
    assert.deepEqual(listGrantedWorkspaceCapabilities(entriesOnly.capabilities, 12, { workspaceName: "funishments" }), [
        "session",
        "actor",
        "entries:read",
        "entries:write",
    ]);

    const filesWritePrincipal = evaluatePrincipalCapabilities(["files:write:funishments"]);
    assert.ok(filesWritePrincipal.ok);
    assert.equal(satisfiesCapabilityScope(filesWritePrincipal.capabilities, "entries:write:12", workspaces), true);
    const narrowedToEntries = attenuatePrincipalScopes(filesWritePrincipal.capabilities, "entries:write:funishments", workspaces);
    assert.equal(narrowedToEntries.ok, true);
    if (narrowedToEntries.ok) {
        assert.equal(effectiveWorkspaceFileAccess(narrowedToEntries.capabilities, 12, "funishments"), "none");
        assert.equal(effectiveWorkspaceEntryAccess(narrowedToEntries.capabilities, 12, "funishments"), "write");
    }

    // 3. Protected control-plane file paths (case-insensitive against APFS/NTFS case-folding).
    for (const protectedPath of [
        ".agents",
        ".agents/mcp.json",
        ".agents/mcp.d/shell.json",
        ".agents/personas/coach/PERSONA.md",
        ".agents/skills/foo/SKILL.md",
        ".agents/.env",
        "./.Agents/MCP.json",
        ".git",
        ".git/config",
        ".GIT/hooks/pre-commit",
        "submodules/foo/.git/config",
        "AGENTS.md",
        "AGENTS.local.md",
        "agents.md",
        "packages/core/AGENTS.md",
        "packages/core/agents.local.md",
    ]) {
        assert.equal(isProtectedControlPlaneFilePath(protectedPath), true, protectedPath);
    }
    for (const ordinaryPath of [
        "",
        "README.md",
        "src/agents.ts",
        "docs/AGENTS-guide.md",
        "src/.agents-notes.md",
        ".github/workflows/ci.yml",
        ".gitignore",
        ".gitattributes",
    ]) {
        assert.equal(isProtectedControlPlaneFilePath(ordinaryPath), false, ordinaryPath);
    }
});
