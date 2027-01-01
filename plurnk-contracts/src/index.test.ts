import test from "node:test";
import assert from "node:assert/strict";
import * as Contracts from "./index.ts";
import { UNKNOWN_POSITION } from "./index.ts";
import proposalProjectionSchema from "../schema/ProposalProjection.json" with { type: "json" };

test("{§proposal-and-model-contracts} ProposalProjection's op keywords are the closed operation alphabet; a runtime tag is the other branch", () => {
    assert.deepEqual(proposalProjectionSchema.properties.op.anyOf[0].enum, Contracts.PLURNK_OPS);
    assert.equal(proposalProjectionSchema.properties.op.anyOf[1].pattern, Contracts.RUNTIME_TAG.source);
});

test("{§whitespace-contract} the package root exposes exactly the supported runtime values", () => {
    assert.deepEqual(Object.keys(Contracts).toSorted(), [
        "APPLICATION_RUNTIME_STREAM_EVENTS",
        "DAEMON_NOTIFICATION_CONTROL_EVENTS",
        "DAEMON_NOTIFICATION_EVENTS",
        "DAEMON_NOTIFICATION_STREAM_EVENTS",
        "EFFORTS",
        "HEADER_ASSUME_SCOPE",
        "HOST_EXEC_RUNTIMES",
        "INTERNAL_ROW_OPS",
        "InvalidOperationResultError",
        "InvalidProblemDetailsError",
        "LOG_ENTRY_KINDS",
        "MAX_TIMER_MS",
        "MCP_SERVER_ALIAS",
        "MCP_WIRE_TOOL",
        "MCP_WORKSPACE_TRANSPORTS",
        "NEUTRAL_IDENTITY_SCOPES",
        "PLURNK_OPS",
        "PROJECT_ROOT_CONFINEMENTS",
        "PROPOSAL_POLICIES",
        "PathSyntax",
        "PlurnkParseError",
        "Problems",
        "QUERY_ASSUME_SCOPE",
        "RUNTIME_TAG",
        "SCIM_CORE_USER_SCHEMA",
        "SESSION_NAME",
        "SESSION_VISIBILITIES",
        "SKILL_NAME",
        "SKILL_WORKSPACE_SOURCES",
        "TurnDisposition",
        "UNKNOWN_POSITION",
        "Validator",
        "WorkspaceNameError",
        "actorsMatch",
        "addressOf",
        "admitBearerRequest",
        "admitBrowserOrigin",
        "assertWorkspaceName",
        "attenuatePrincipalScopes",
        "buildCorsHeaders",
        "buildMcpResourceUri",
        "buildMessageAttachmentResourceUri",
        "classifyMimetype",
        "classifyWithHandler",
        "configuredCapabilityScopes",
        "createInsufficientScopeRefusal",
        "deriveWorkspaceSessionCapabilityScope",
        "effectiveWorkspaceEntryAccess",
        "effectiveWorkspaceFileAccess",
        "effectiveWorkspaceScheduleAccess",
        "emptyLogAddressColumns",
        "errnoCode",
        "evaluatePrincipalCapabilities",
        "excerptOf",
        "extensionForMimetype",
        "extractActor",
        "extractExteriorActorId",
        "extractMessageId",
        "extractW3cTraceContext",
        "formatExteriorActorInput",
        "formatJsonDocument",
        "formatNotificationId",
        "formatNotificationSource",
        "formatProblemSummary",
        "globalEntriesAccessCeiling",
        "globalFilesAccessCeiling",
        "globalScheduleAccessCeiling",
        "hasAnyActorAccess",
        "hasAnySessionAccess",
        "hasAnyWorkspaceEntryGrant",
        "hasAnyWorkspaceFileGrant",
        "hasAsciiControl",
        "hasConfiguredCapabilityScopes",
        "hasWorkspaceParticipantAccess",
        "hasWorkspaceSessionAccess",
        "intersectSessionCapabilityScopes",
        "isActiveLoopLifecycle",
        "isAllowedFilesOnlyAcpAction",
        "isApplicationRuntimeStreamEvent",
        "isBinaryMimetype",
        "isCapabilityNamespaceScope",
        "isDaemonNotificationEvent",
        "isDaemonNotificationStreamEvent",
        "isDefaultExteriorActor",
        "isExecution",
        "isExecutionOp",
        "isLogEntryKind",
        "isLoopbackHost",
        "isMalformedCapabilityScope",
        "isPlurnkOp",
        "isProtectedControlPlaneFilePath",
        "isRecord",
        "isRuntimeTelemetryNotice",
        "isSafeInteger",
        "isSessionCapabilitySubset",
        "isSessionVisibility",
        "isValidActorPhotoUrl",
        "isValidWorkspaceName",
        "isWorkspaceActorOnlyPrincipal",
        "isWorkspaceFullAuthority",
        "lifecycleOfLoopStatus",
        "listGrantedWorkspaceCapabilities",
        "listGrantedWorkspaceEntryCapabilities",
        "listGrantedWorkspaceFileCapabilities",
        "listGrantedWorkspaceScheduleCapabilities",
        "matchesNotificationFilter",
        "mimetypeForExtension",
        "normalizeExteriorActorProfiles",
        "normalizeFunctionalitySelectors",
        "normalizeScimUserInput",
        "normalizeSessionCapabilityScope",
        "notificationSeqOf",
        "parseCapabilityScope",
        "parseExteriorActor",
        "parseFunctionalityProvenance",
        "parseHttpRequestTarget",
        "parseScopedRoute",
        "parseStoredSessionCapabilityScope",
        "parseW3cTraceparent",
        "primaryScimPhotoUrl",
        "projectAdmissionSubject",
        "projectExteriorActorProfile",
        "projectPersonaProfile",
        "projectPublicScimUser",
        "renderJsonResult",
        "requestOrigin",
        "requiredWorkspaceCapabilityForFileAction",
        "resolveExecutionStreamTarget",
        "resolvePrincipalWorkspaceNames",
        "resolvePublicOrigin",
        "resourcePath",
        "sanitizeActorDisplayName",
        "sanitizeActorHandle",
        "sanitizeW3cTracestate",
        "satisfiesAnyCapabilityScope",
        "satisfiesCapabilityScope",
        "scimUserToActorProfile",
        "selectSessionLoop",
        "serializeSessionCapabilityScope",
        "sessionAllowsAnyMcpToolOnServer",
        "sessionAllowsEntries",
        "sessionAllowsFiles",
        "sessionAllowsHostExec",
        "sessionAllowsMcpServer",
        "sessionAllowsMcpTool",
        "sessionAllowsNet",
        "sessionAllowsSchedule",
        "sessionEntryAccess",
        "sessionFileAccess",
        "sessionNetAccess",
        "sessionScheduleAccess",
        "stripMimetypeParameters",
        "summarizeExecutionChannels",
        "toDaemonControlEnvelope",
        "toDaemonNotification",
        "toolKindOf",
        "validateWorkspaceName",
        "writtenOp",
    ]);
});

test("{§mcp-expressions} isPlurnkOp admits the operation alphabet and nothing else", () => {
    for (const op of Contracts.PLURNK_OPS) {
        assert.equal(Contracts.isPlurnkOp(op), true, op);
        assert.equal(Contracts.isExecutionOp(op), false, op);
    }
    for (const other of ["FIND", "Read", "sh", "extension", "error", "", " find", null, undefined, 7, ["find"]]) {
        assert.equal(Contracts.isPlurnkOp(other), false, JSON.stringify(other));
    }
    assert.equal(Contracts.isExecutionOp("sh"), true);
    assert.equal(Contracts.isExecutionOp("extension"), false);
    assert.equal(Contracts.isExecutionOp("error"), false);
});

test("{§parse-recovery} unknown statement position is one frozen contracts-owned value", () => {
    assert.deepEqual(UNKNOWN_POSITION, { line: 0, column: 0 });
    assert.equal(Object.isFrozen(UNKNOWN_POSITION), true);
});

test("{§turn-source-resources} {§db-migrations} LOG_ENTRY_KINDS and isLogEntryKind enumerate the closed log_entries.attrs kind union", () => {
    assert.deepEqual(Contracts.LOG_ENTRY_KINDS, [
        "emission",
        "message",
        "loop_termination",
        "entry_materialized",
        "emissionAttempt",
    ]);
    assert.equal(Object.isFrozen(Contracts.LOG_ENTRY_KINDS), true);
    for (const kind of Contracts.LOG_ENTRY_KINDS) assert.equal(Contracts.isLogEntryKind(kind), true, kind);
    for (const other of ["ops", "reasoning", "note", "", null, undefined, 42]) {
        assert.equal(Contracts.isLogEntryKind(other), false, JSON.stringify(other));
    }
});

test("{§op-shapes} {§acp-plurnk-metadata} toolKindOf and TurnDisposition classify core verbs and wait outcomes", () => {
    assert.equal(Contracts.toolKindOf("note", null), "think");
    assert.equal(Contracts.toolKindOf("wait", null), "think");
    assert.equal(Contracts.toolKindOf("read", "https"), "fetch");
    assert.equal(Contracts.toolKindOf("read", "file"), "read");
    assert.equal(Contracts.TurnDisposition.isOp("wait"), true);
    assert.equal(Contracts.TurnDisposition.isOp("done"), false);
    assert.equal(Contracts.TurnDisposition.is({ op: "wait" }), true);
    assert.equal(Contracts.TurnDisposition.is({ op: "send" }), false);
    assert.equal(Contracts.TurnDisposition.is({}), false);
    const waitWithBody: Contracts.DispositionStatement = {
        op: "wait",
        target: null,
        lineMarker: null,
        seconds: null,
        body: "Awaiting stream.",
        aside: null,
        position: UNKNOWN_POSITION,
    };
    const waitEmpty: Contracts.DispositionStatement = {
        op: "wait",
        target: null,
        lineMarker: null,
        seconds: null,
        body: null,
        aside: null,
        position: UNKNOWN_POSITION,
    };
    assert.equal(Contracts.TurnDisposition.bodyText(waitWithBody), "Awaiting stream.");
    assert.equal(Contracts.TurnDisposition.bodyText(waitEmpty), "");
    assert.equal(Contracts.TurnDisposition.status(waitWithBody), 202);
});

test("{§application-session-observation} toDaemonNotification and matchesNotificationFilter project and filter the closed notification union", () => {
    assert.equal(Contracts.DAEMON_NOTIFICATION_EVENTS.length, 25);
    assert.equal(Contracts.DAEMON_NOTIFICATION_STREAM_EVENTS.length, 27);
    assert.equal(Contracts.APPLICATION_RUNTIME_STREAM_EVENTS.length, 6);
    assert.equal(Contracts.isDaemonNotificationEvent("xyz.plurnk.workspace.deleted"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("xyz.plurnk.workspace.file-changed"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("xyz.plurnk.workspace.entry-changed"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("xyz.plurnk.schedule.changed"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("xyz.plurnk.storage.changed"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("xyz.plurnk.service.hibernating"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("xyz.plurnk.session.created"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("xyz.plurnk.session.replied"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("log/entry"), false);
    assert.equal(Contracts.isDaemonNotificationStreamEvent("xyz.plurnk.notifications.snapshot"), true);
    assert.equal(Contracts.isDaemonNotificationStreamEvent("xyz.plurnk.notifications.resync"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("xyz.plurnk.config.changed"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("xyz.plurnk.functionality.changed"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("xyz.plurnk.loop.started"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("xyz.plurnk.loop.parked"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("xyz.plurnk.loop.gate-settled"), true);
    assert.equal(Contracts.isDaemonNotificationEvent("reasoning/event"), false);
    assert.equal(Contracts.isDaemonNotificationEvent("stream/event"), false);
    assert.equal(Contracts.isApplicationRuntimeStreamEvent("log/entry"), true);
    assert.equal(Contracts.isApplicationRuntimeStreamEvent("reasoning/event"), true);
    assert.equal(Contracts.isApplicationRuntimeStreamEvent("runtime/telemetry"), true);
    assert.equal(
        Contracts.isRuntimeTelemetryNotice({
            source: "engine:turn",
            kind: "turn_queued",
            level: "info",
            message: "queued for model lane (1/2)",
        }),
        true,
    );
    assert.equal(
        Contracts.isRuntimeTelemetryNotice({
            source: "engine:turn",
            kind: "turn_awaiting_model",
            level: "info",
            message: "awaiting model response",
        }),
        true,
    );
    assert.equal(
        Contracts.isRuntimeTelemetryNotice({
            source: "engine:capacity",
            kind: "budget_exceeded",
            level: "warn",
            message: "Context budget exceeded.",
        }),
        false,
    );

    const createdWorkspace = Contracts.toDaemonNotification(
        1,
        null,
        "xyz.plurnk.workspace.created",
        { id: 10, name: "alpha", projectRoot: "/tmp/alpha", projectLabel: "/tmp/alpha" },
        1700000000000,
    );
    assert.deepEqual(createdWorkspace, {
        specversion: "1.0",
        id: "1",
        source: "plurnk:///workspaces/10",
        type: "xyz.plurnk.workspace.created",
        time: "2023-11-14T22:13:20.000Z",
        datacontenttype: "application/json",
        workspaceid: 10,
        data: { id: 10, name: "alpha", projectRoot: "/tmp/alpha", projectLabel: "/tmp/alpha" },
    });
    assert.equal(Contracts.notificationSeqOf(createdWorkspace), 1);
    assert.equal(Contracts.notificationSeqOf("abc12345:42"), 42);
    Contracts.Validator.assertDaemonNotification(createdWorkspace);

    const createdSession = Contracts.toDaemonNotification(
        2,
        10,
        "xyz.plurnk.session.created",
        {
            id: 42,
            workspaceId: 10,
            workspaceName: "alpha",
            projectRoot: "/tmp/alpha",
            projectLabel: "/tmp/alpha",
            name: "main",
            parentSessionId: null,
            origin: "model",
            kind: "root",
            lifecycle: "idle",
        },
        1700000000001,
    );
    assert.equal(createdSession.workspaceid, 10);
    assert.equal(createdSession.sessionid, 42);
    assert.equal(createdSession.source, "plurnk:///workspaces/10/sessions/42");
    assert.equal(Contracts.matchesNotificationFilter(createdSession), true);
    assert.equal(Contracts.matchesNotificationFilter(createdSession, { events: ["xyz.plurnk.session.created"], workspaceId: 10, sessionId: 42 }), true);
    assert.equal(Contracts.matchesNotificationFilter(createdSession, { events: ["xyz.plurnk.loop.terminated"] }), false);
    assert.equal(Contracts.matchesNotificationFilter(createdSession, { workspaceId: 99 }), false);
    assert.equal(Contracts.matchesNotificationFilter(createdSession, { sessionId: 99 }), false);

    const archivedSubtree = Contracts.toDaemonNotification(
        3,
        10,
        "xyz.plurnk.session.archived",
        { id: 42, archivedAt: "2026-11-10T00:00:00.000Z", sessionIds: [42, 43] },
        1700000000002,
    );
    assert.equal(Contracts.matchesNotificationFilter(archivedSubtree, { sessionId: 43 }), true);

    const loopStarted = Contracts.toDaemonNotification(
        4,
        10,
        "xyz.plurnk.loop.started",
        { sessionId: 42, loopId: 5, loopSeq: 1 },
        1700000000003,
    );
    assert.equal(loopStarted.sessionid, 42);
    assert.equal(Contracts.matchesNotificationFilter(loopStarted, { events: ["xyz.plurnk.loop.started"], sessionId: 42 }), true);

    const loopParked = Contracts.toDaemonNotification(
        5,
        10,
        "xyz.plurnk.loop.parked",
        { sessionId: 42, loopId: 5, loopSeq: 1, status: 202 },
        1700000000004,
    );
    assert.equal(loopParked.sessionid, 42);
    assert.equal(Contracts.matchesNotificationFilter(loopParked, { events: ["xyz.plurnk.loop.parked"], sessionId: 42 }), true);

    assert.deepEqual(Contracts.SESSION_VISIBILITIES, ["workspace", "actor"]);
    assert.equal(Object.isFrozen(Contracts.SESSION_VISIBILITIES), true);
    assert.equal(Contracts.isSessionVisibility("workspace"), true);
    assert.equal(Contracts.isSessionVisibility("actor"), true);
    assert.equal(Contracts.isSessionVisibility("private"), false);
    assert.equal(Contracts.isSessionVisibility(null), false);

    const entryChanged = Contracts.toDaemonNotification(
        6,
        null,
        "xyz.plurnk.workspace.entry-changed",
        {
            workspaceId: 10,
            target: "workspace:///notes/todo.md",
            source: "client",
            event: "write",
            revision: "f".repeat(64),
        },
        1700000000005,
    );
    assert.equal(entryChanged.workspaceid, 10);
    Contracts.Validator.assertDaemonNotification(entryChanged);

    const scheduleChanged = Contracts.toDaemonNotification(
        7,
        null,
        "xyz.plurnk.schedule.changed",
        {
            workspaceId: 10,
            alias: "daily-math",
            event: "status",
            status: "review",
            owner: "session://coach",
            assignee: "acp://kid1",
        },
        1700000000006,
    );
    assert.equal(scheduleChanged.workspaceid, 10);
    Contracts.Validator.assertDaemonNotification(scheduleChanged);

    Contracts.Validator.assertMcpServerDefinition({
        type: "stdio",
        command: "npx",
        plurnkSkills: ["homework-coach", "family-planner"],
    });
    Contracts.Validator.assertMcpServerDefinition({
        type: "streamable-http",
        url: "https://mcp.example/v1",
        plurnkSkills: {
            "homework-coach": { sha256: "a".repeat(64) },
        },
    });
    assert.throws(() =>
        Contracts.Validator.assertMcpServerDefinition({
            type: "stdio",
            command: "npx",
            plurnkSkills: ["*"],
        }),
    );

    const deleted = Contracts.Validator.assertClientEntryDeleteResult({
        deleted: true,
        target: "workspace:///notes/todo.md",
        channel: "body",
        previousRevision: "a".repeat(64),
    });
    assert.equal(deleted.deleted, true);
});

test("{§application-session-observation} admitBearerRequest enforces async Bearer and query-token admission", async () => {
    const anonymousCredentials: Contracts.CredentialAuthority = {
        verify: () => null,
        publish: () => {},
        face: () => null,
    };
    assert.deepEqual(await Contracts.admitBearerRequest(anonymousCredentials, { headers: {} }), {
        ok: true,
        subject: null,
    });

    const verifyActive = async (token: string) =>
        token === "good-acp"
            ? { subject: "operator", scopes: ["openid"], expiresAt: 9999999999999 }
            : null;
    const activeCredentials: Contracts.CredentialAuthority = {
        face: () => ({ issuer: () => "http://127.0.0.1:1066", verify: verifyActive }),
        publish: () => {},
        verify: verifyActive,
    };

    const missing = await Contracts.admitBearerRequest(activeCredentials, { headers: {} });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.problem.status, 401);

    const invalid = await Contracts.admitBearerRequest(activeCredentials, { headers: { authorization: "Bearer bad" } });
    assert.equal(invalid.ok, false);
    if (!invalid.ok) assert.equal(invalid.problem.status, 401);

    const admitted = await Contracts.admitBearerRequest(
        activeCredentials,
        { headers: { "sec-websocket-protocol": "acp, bearer.good-acp" }, url: "/acp" },
        { allowWebSocketBearer: true },
    );
    assert.deepEqual(admitted, { ok: true, subject: "operator", scopes: ["openid"], expiresAt: 9999999999999 });
});

test("{§contract-representations} mimetypeForExtension and extensionForMimetype resolve SARIF and compound .sarif.json suffixes", () => {
    assert.equal(Contracts.extensionForMimetype("application/sarif+json"), ".sarif");
    assert.equal(Contracts.mimetypeForExtension(".sarif"), "application/sarif+json");
    assert.equal(Contracts.mimetypeForExtension(".sarif.json"), "application/sarif+json");
    assert.equal(Contracts.mimetypeForExtension("reports/codeql.sarif.json"), "application/sarif+json");
    assert.equal(Contracts.mimetypeForExtension("reports/package.json"), "application/json");
    assert.deepEqual(Contracts.classifyMimetype("application/sarif+json"), { binary: false, source: "heuristic" });
    assert.equal(
        Contracts.buildMessageAttachmentResourceUri("coach", 4, 33, 0, "proofs/leo-math.png"),
        "plurnk:///messages/coach/4/33/0/proofs/leo-math.png",
    );
    assert.equal(Contracts.hasAsciiControl("clean-text"), false);
    assert.equal(Contracts.hasAsciiControl("bad\u0000text"), true);
    assert.deepEqual(
        Contracts.parseFunctionalityProvenance({ kind: "source", source: "rewards:///skills/rubric", reference: "v1" }),
        { kind: "source", source: "rewards:///skills/rubric", reference: "v1" },
    );
    assert.equal(Contracts.parseFunctionalityProvenance({ kind: 42 }), undefined);
    const fullPersona: Contracts.ApplicationPersonaProjection = {
        name: "gookie",
        title: "Coach Gookie",
        description: "Family coach",
        body: "Secret prompt",
        source: "/srv/gookie/PERSONA.md",
        model: "fast",
        effort: "high",
        scopes: ["entries:read"],
        skills: ["homework-coach"],
        mcp: ["!unsafe-server"],
        visibility: "actor",
        metadata: { emoji: "🐹" },
    };
    assert.deepEqual(Contracts.projectPersonaProfile(fullPersona), {
        name: "gookie",
        title: "Coach Gookie",
        description: "Family coach",
        metadata: { emoji: "🐹" },
    });
});
