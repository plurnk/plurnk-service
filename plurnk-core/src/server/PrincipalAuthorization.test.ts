import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
    toDaemonNotification,
    type ApplicationDaemonPolicy,
    type CredentialAuthority,
} from "@plurnk/plurnk-contracts";
import {
    authorizeWorkspaceFileAccess,
    evaluatePrincipalFromCredentials,
    filterWorkspacesForPrincipal,
    isPrincipalFullAuthority,
    isPrincipalNotificationVisible,
    normalizeFileChangeActor,
    reflectDaemonPolicyForPrincipal,
} from "./PrincipalAuthorization.ts";

const makeCredentials = (scopesSupported?: readonly string[]): CredentialAuthority => ({
    verify: async () => null,
    publish: () => {},
    face: () => ({
        issuer: () => "https://plurnk.example.com",
        ...(scopesSupported === undefined ? {} : { scopesSupported }),
        verify: async () => null,
    }),
});

test("{§credential-authority} {§operator-config-workspace-settings} reflectDaemonPolicyForPrincipal keeps full authority unchanged and narrows restricted principals", () => {
    const basePolicy: ApplicationDaemonPolicy = {
        projectRoot: "confined",
        families: ["env", "mcp", "members", "personas", "schedule", "skills"],
        familyScopes: {
            env: ["service", "workspace", "session"],
            mcp: ["service", "workspace"],
            members: ["workspace"],
            personas: ["service", "workspace"],
            schedule: ["service", "workspace"],
            skills: ["service", "workspace"],
        },
        config: { allowlist: ["PLURNK_MODEL"], writable: true },
        mcp: { workspaceTransports: ["stdio", "streamable-http"], publicOnly: false },
        skills: { workspaceSources: ["local", "git"], publicOnly: false },
        schedule: { minIntervalSeconds: 60, maxPerWorkspace: 10, maxTotal: 50 },
    };

    const fullCaps = evaluatePrincipalFromCredentials(["openid", "acp"], makeCredentials(["acp", "files:read"]));
    assert.equal(isPrincipalFullAuthority(fullCaps), true);
    assert.equal(reflectDaemonPolicyForPrincipal(basePolicy, fullCaps), basePolicy);

    const roCaps = evaluatePrincipalFromCredentials(["openid", "files:read:12"], makeCredentials(["acp", "files:read"]));
    assert.equal(isPrincipalFullAuthority(roCaps), false);
    assert.deepEqual(reflectDaemonPolicyForPrincipal(basePolicy, roCaps), {
        projectRoot: "confined",
        capabilities: { acp: false, session: false, actor: false, files: "read", schedule: "none" },
        families: [],
        familyScopes: {},
    });

    const rwCaps = evaluatePrincipalFromCredentials(["files:write:12"], makeCredentials(["acp", "files:write"]));
    assert.deepEqual(reflectDaemonPolicyForPrincipal(basePolicy, rwCaps), {
        projectRoot: "confined",
        capabilities: { acp: false, session: false, actor: false, files: "write", schedule: "none" },
        families: [],
        familyScopes: {},
    });

    const headlessPolicy: ApplicationDaemonPolicy = {
        ...basePolicy,
        projectRoot: "none",
        families: ["env", "mcp", "personas", "schedule", "skills"],
        familyScopes: { env: ["service", "workspace", "session"] },
    };
    assert.deepEqual(reflectDaemonPolicyForPrincipal(headlessPolicy, rwCaps), {
        projectRoot: "none",
        capabilities: { acp: false, session: false, actor: false, files: "none", schedule: "none" },
        families: [],
        familyScopes: {},
    });

    const wsAdminCaps = evaluatePrincipalFromCredentials(["acp:alpha"], makeCredentials(["acp"]));
    assert.deepEqual(reflectDaemonPolicyForPrincipal(basePolicy, wsAdminCaps), {
        projectRoot: "confined",
        capabilities: { acp: false, session: true, actor: true, files: "write", schedule: "write" },
        families: ["env", "mcp", "members", "personas", "schedule", "skills"],
        familyScopes: {
            env: ["workspace", "session"],
            mcp: ["workspace"],
            members: ["workspace"],
            personas: ["workspace"],
            schedule: ["workspace"],
            skills: ["workspace"],
        },
        config: { allowlist: ["PLURNK_MODEL"], writable: true },
        mcp: { workspaceTransports: ["stdio", "streamable-http"], publicOnly: false },
        skills: { workspaceSources: ["local", "git"], publicOnly: false },
        schedule: { minIntervalSeconds: 60, maxPerWorkspace: 10, maxTotal: 50 },
    });

    const sessionCaps = evaluatePrincipalFromCredentials(["session:alpha", "files:read:alpha"], makeCredentials(["acp"]));
    assert.deepEqual(reflectDaemonPolicyForPrincipal(basePolicy, sessionCaps), {
        projectRoot: "confined",
        capabilities: { acp: false, session: true, actor: true, files: "read", schedule: "none" },
        families: [],
        familyScopes: {},
    });

    const scheduleOnlyCaps = evaluatePrincipalFromCredentials(["schedule:write:alpha"], makeCredentials(["acp"]));
    assert.deepEqual(reflectDaemonPolicyForPrincipal(basePolicy, scheduleOnlyCaps), {
        projectRoot: "confined",
        capabilities: { acp: false, session: false, actor: false, files: "none", schedule: "write" },
        families: ["schedule"],
        familyScopes: { schedule: ["workspace"] },
        schedule: { minIntervalSeconds: 60, maxPerWorkspace: 10, maxTotal: 50 },
    });
});

test("{§credential-authority} {§workspace-files} authorizeWorkspaceFileAccess and filterWorkspacesForPrincipal enforce confinement intersection and non-enumerable refusals", async (t) => {
    const base = await mkdtemp(join(tmpdir(), "plurnk-authz-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const ws12Root = join(base, "ws12");
    const ws15Root = join(base, "ws15");
    const outsideRoot = await mkdtemp(join(tmpdir(), "plurnk-authz-out-"));
    t.after(() => rm(outsideRoot, { recursive: true, force: true }));
    await mkdir(ws12Root, { recursive: true });
    await mkdir(ws15Root, { recursive: true });

    const env = { ...process.env, PLURNK_SERVICE_PROJECT_ROOT_BASE: base };
    const ws12 = { id: 12, name: "twelve", projectRoot: ws12Root, projectLabel: "ws12", createdAt: "2026-12-10T00:00:00Z", archivedAt: null };
    const ws15 = { id: 15, name: "fifteen", projectRoot: ws15Root, projectLabel: "ws15", createdAt: "2026-12-10T00:00:00Z", archivedAt: null };
    const wsHeadless = { id: 20, name: "headless", projectRoot: null, projectLabel: null, createdAt: "2026-12-10T00:00:00Z", archivedAt: null };
    const wsOutside = { id: 25, name: "outside", projectRoot: outsideRoot, projectLabel: outsideRoot, createdAt: "2026-12-10T00:00:00Z", archivedAt: null };

    const mixedCaps = evaluatePrincipalFromCredentials(["files:write:12", "files:read:15"], makeCredentials());
    assert.deepEqual(await authorizeWorkspaceFileAccess(mixedCaps, ws12, "write", { env }), { ok: true, access: "write" });
    assert.deepEqual(await authorizeWorkspaceFileAccess(mixedCaps, ws15, "read", { env }), { ok: true, access: "read" });
    assert.deepEqual(await authorizeWorkspaceFileAccess(mixedCaps, ws15, "write", { env }), {
        ok: false,
        reason: "insufficient-scope",
        requiredScope: "files:write:15",
    });
    assert.deepEqual(await authorizeWorkspaceFileAccess(mixedCaps, null, "read", { env }), { ok: false, reason: "not-found" });
    assert.deepEqual(await authorizeWorkspaceFileAccess(mixedCaps, wsHeadless, "read", { env }), { ok: false, reason: "not-found" });
    assert.deepEqual(await authorizeWorkspaceFileAccess(mixedCaps, wsOutside, "read", { env }), { ok: false, reason: "not-found" });

    // Global files:write still respects confinement: headless and outside-base workspaces are omitted and non-enumerable.
    const globalWriteCaps = evaluatePrincipalFromCredentials(["files:write"], makeCredentials());
    assert.deepEqual(await authorizeWorkspaceFileAccess(globalWriteCaps, wsHeadless, "read", { env }), { ok: false, reason: "not-found" });
    assert.deepEqual(await authorizeWorkspaceFileAccess(globalWriteCaps, wsOutside, "read", { env }), { ok: false, reason: "not-found" });

    const filteredMixed = await filterWorkspacesForPrincipal([ws12, ws15, wsHeadless, wsOutside], mixedCaps, { env });
    assert.deepEqual(
        filteredMixed.map((w) => ({ id: w.id, capabilities: w.capabilities })),
        [
            { id: 12, capabilities: ["files:read", "files:write"] },
            { id: 15, capabilities: ["files:read"] },
        ],
    );

    const filteredGlobal = await filterWorkspacesForPrincipal([ws12, wsHeadless, wsOutside], globalWriteCaps, { env });
    assert.deepEqual(
        filteredGlobal.map((w) => ({ id: w.id, capabilities: w.capabilities })),
        [{ id: 12, capabilities: ["files:read", "files:write"] }],
    );

    const fullCaps = evaluatePrincipalFromCredentials(undefined, makeCredentials());
    const filteredFull = await filterWorkspacesForPrincipal([ws12, wsHeadless], fullCaps, { env });
    assert.deepEqual(filteredFull, [ws12, wsHeadless]);
    assert.equal(Object.hasOwn(filteredFull[0] ?? {}, "capabilities"), false);
});

test("{§credential-authority} {§notifications} {§workspace-files} isPrincipalNotificationVisible and normalizeFileChangeActor protect ungranted workspaces and normalize display actors", () => {
    const roCaps = evaluatePrincipalFromCredentials(["files:read:12"], makeCredentials());
    const granted = new Set([12]);

    const fileChanged12 = toDaemonNotification(1, 12, "xyz.plurnk.workspace.file-changed", {
        workspaceId: 12,
        paths: ["README.md"],
        source: "client",
        event: "write",
        actor: "alice",
    }, 1_700_000_000_000);
    const fileChanged99 = toDaemonNotification(2, 99, "xyz.plurnk.workspace.file-changed", {
        workspaceId: 99,
        paths: ["secret.txt"],
        source: "client",
        event: "write",
    }, 1_700_000_000_001);
    const sessionReplied12 = toDaemonNotification(3, 12, "xyz.plurnk.session.replied", {
        workspaceId: 12,
        sessionId: 1,
        workspaceName: "twelve",
        sessionName: "session1",
        loopId: 1,
        loopSeq: 1,
        op: "done",
        uri: "log:///1/1/1/done",
        reply: {
            id: 1,
            coordinate: "1/1/1",
            completion: 200,
            at: 1_700_000_000_002,
            excerpt: "secret",
            continued: false,
        },
    }, 1_700_000_000_002);
    const hibernating = toDaemonNotification(4, null, "xyz.plurnk.service.hibernating", {
        idleSince: "2026-12-10T00:00:00Z",
        nextWakeAt: null,
    }, 1_700_000_000_003);

    const storageChanged = toDaemonNotification(5, 12, "xyz.plurnk.storage.changed", {
        state: "normal",
        usedBytes: 1024,
        quotaBytes: 4096,
        percent: 25,
        reclaimableBytes: 0,
        workspaceId: 12,
    }, 1_700_000_000_004);

    assert.equal(isPrincipalNotificationVisible(roCaps, fileChanged12, granted), true);
    assert.equal(isPrincipalNotificationVisible(roCaps, fileChanged99, granted), false);
    assert.equal(isPrincipalNotificationVisible(roCaps, sessionReplied12, granted), false);
    assert.equal(isPrincipalNotificationVisible(roCaps, hibernating, granted), false);
    assert.equal(isPrincipalNotificationVisible(roCaps, storageChanged, granted), false);

    assert.equal(normalizeFileChangeActor(undefined), undefined);
    assert.equal(normalizeFileChangeActor("   "), undefined);
    assert.equal(normalizeFileChangeActor("Alice\nSmith"), "Alice Smith");
});

test("{§credential-authority} {§notifications} {§workspace-files} symbolic workspace names and actor[:<ws>] scopes authorize workspace listing, file access, and notification visibility", async (t) => {
    const base = await mkdtemp(join(tmpdir(), "plurnk-authz-symbolic-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const gookieRoot = join(base, "gookie");
    const otherRoot = join(base, "other");
    await mkdir(gookieRoot, { recursive: true });
    await mkdir(otherRoot, { recursive: true });

    const env = { ...process.env, PLURNK_SERVICE_PROJECT_ROOT_BASE: base };
    const wsGookie = {
        id: 7,
        name: "gookie",
        projectRoot: gookieRoot,
        projectLabel: "gookie",
        createdAt: "2026-12-20T00:00:00Z",
        archivedAt: null,
    };
    const wsHeadlessGookie = {
        id: 8,
        name: "headless-gookie",
        projectRoot: null,
        projectLabel: null,
        createdAt: "2026-12-20T00:00:00Z",
        archivedAt: null,
    };
    const wsOther = {
        id: 9,
        name: "other",
        projectRoot: otherRoot,
        projectLabel: "other",
        createdAt: "2026-12-20T00:00:00Z",
        archivedAt: null,
    };

    const symbolicFilesCaps = evaluatePrincipalFromCredentials(["files:read:gookie"], makeCredentials());
    assert.deepEqual(await authorizeWorkspaceFileAccess(symbolicFilesCaps, wsGookie, "read", { env }), {
        ok: true,
        access: "read",
    });
    assert.deepEqual(await authorizeWorkspaceFileAccess(symbolicFilesCaps, wsGookie, "write", { env }), {
        ok: false,
        reason: "insufficient-scope",
        requiredScope: "files:write:7",
    });
    assert.deepEqual(await authorizeWorkspaceFileAccess(symbolicFilesCaps, wsOther, "read", { env }), {
        ok: false,
        reason: "not-found",
    });

    const actorCaps = evaluatePrincipalFromCredentials(
        ["actor:gookie", "actor:headless-gookie"],
        makeCredentials(),
    );
    const filteredActor = await filterWorkspacesForPrincipal(
        [wsGookie, wsHeadlessGookie, wsOther],
        actorCaps,
        { env },
    );
    assert.deepEqual(
        filteredActor.map((w) => ({ id: w.id, name: w.name, capabilities: w.capabilities })),
        [
            { id: 7, name: "gookie", capabilities: ["actor"] },
            { id: 8, name: "headless-gookie", capabilities: ["actor"] },
        ],
    );

    const sessionSymbolicCaps = evaluatePrincipalFromCredentials(["session:gookie"], makeCredentials());
    const filteredSession = await filterWorkspacesForPrincipal(
        [wsGookie, wsHeadlessGookie, wsOther],
        sessionSymbolicCaps,
        { env },
    );
    assert.deepEqual(
        filteredSession.map((w) => ({ id: w.id, name: w.name, capabilities: w.capabilities })),
        [{ id: 7, name: "gookie", capabilities: ["session", "actor"] }],
    );

    const acpSymbolicCaps = evaluatePrincipalFromCredentials(["acp:gookie"], makeCredentials());
    const filteredAcp = await filterWorkspacesForPrincipal([wsGookie, wsOther], acpSymbolicCaps, { env });
    assert.deepEqual(
        filteredAcp.map((w) => ({ id: w.id, capabilities: w.capabilities })),
        [
            {
                id: 7,
                capabilities: [
                    "acp",
                    "session",
                    "actor",
                    "files:read",
                    "files:write",
                    "schedule:read",
                    "schedule:write",
                ],
            },
        ],
    );

    const grantedIds = new Set([7]);
    const grantedNames = new Map([[7, "gookie"]]);
    const replied7 = toDaemonNotification(
        10,
        7,
        "xyz.plurnk.session.replied",
        {
            workspaceId: 7,
            sessionId: 1,
            workspaceName: "gookie",
            sessionName: "s1",
            loopId: 1,
            loopSeq: 1,
            op: "done",
            uri: "log:///1/1/1/done",
            reply: {
                id: 1,
                coordinate: "1/1/1",
                completion: 200,
                at: 1_700_000_000_000,
                excerpt: "hi",
                continued: false,
            },
        },
        1_700_000_000_000,
    );
    assert.equal(isPrincipalNotificationVisible(actorCaps, replied7, grantedIds, grantedNames), true);
    assert.equal(isPrincipalNotificationVisible(sessionSymbolicCaps, replied7, grantedIds, grantedNames), true);
    assert.equal(isPrincipalNotificationVisible(symbolicFilesCaps, replied7, grantedIds, grantedNames), false);

    const scheduleCaps = evaluatePrincipalFromCredentials(
        ["schedule:read:gookie", "schedule:write:headless-gookie"],
        makeCredentials(),
    );
    const filteredSchedule = await filterWorkspacesForPrincipal(
        [wsGookie, wsHeadlessGookie, wsOther],
        scheduleCaps,
        { env },
    );
    assert.deepEqual(
        filteredSchedule.map((w) => ({ id: w.id, name: w.name, capabilities: w.capabilities })),
        [
            { id: 7, name: "gookie", capabilities: ["schedule:read"] },
            { id: 8, name: "headless-gookie", capabilities: ["schedule:read", "schedule:write"] },
        ],
    );
    const scheduleChanged7 = toDaemonNotification(
        11,
        7,
        "xyz.plurnk.schedule.changed",
        {
            workspaceId: 7,
            alias: "math-practice",
            event: "status",
            status: "review",
        },
        1_700_000_000_001,
    );
    const fileChanged7 = toDaemonNotification(
        12,
        7,
        "xyz.plurnk.workspace.file-changed",
        {
            workspaceId: 7,
            paths: ["notes.md"],
            source: "client",
            event: "write",
        },
        1_700_000_000_002,
    );
    assert.equal(isPrincipalNotificationVisible(scheduleCaps, scheduleChanged7, grantedIds, grantedNames), true);
    assert.equal(isPrincipalNotificationVisible(scheduleCaps, replied7, grantedIds, grantedNames), false);
    assert.equal(isPrincipalNotificationVisible(scheduleCaps, fileChanged7, grantedIds, grantedNames), false);
});
