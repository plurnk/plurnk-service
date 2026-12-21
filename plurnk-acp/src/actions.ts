// {§acp-action-binding} {§acp-daemon-client} `_plurnk/action` router, schema validation, and module-action coordinator.

import { RequestError, methods, type SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    Validator,
    createInsufficientScopeRefusal,
    evaluatePrincipalCapabilities,
    hasAnyActorAccess,
    hasAnySessionAccess,
    hasWorkspaceParticipantAccess,
    isAllowedFilesOnlyAcpAction,
    isRecord,
    isWorkspaceFullAuthority,
    parseExteriorActor,
    type PrincipalCapabilities,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { ActorDirectory } from "./actors.ts";
import { buildAvailableCommands } from "./session-commands.ts";
import {
    OWNER_ADDRESS,
    formatSessionId,
    resolveCallerIdentity,
    toRequestError,
    workspaceScopeTarget,
    type AcpPeer,
    type BoundSession,
} from "./sessions.ts";
import { dispatchBuiltinAction, resolveActionTarget } from "./actions/builtin.ts";
import { BUILTIN_ACTIONS, TARGET_PROPS, formatParameterRejection } from "./actions/schemas.ts";
import { runSlashCommand } from "./actions/slash.ts";

export const isAllowedFilesPrincipalAction = (
    kind: string,
    capabilities: PrincipalCapabilities,
): boolean =>
    isAllowedFilesOnlyAcpAction(kind) ||
    ((kind === "entry.write" || kind === "entry.delete") &&
        (capabilities.filesAll !== "none" ||
            capabilities.filesByWorkspace.size > 0 ||
            capabilities.filesByWorkspaceName.size > 0));

export const isAllowedActorParticipantAction = (kind: string): boolean =>
    kind === "ping" ||
    kind === "discover" ||
    kind === "workspace.list" ||
    kind === "workspace.actors.list" ||
    kind === "workspace.mcp.oauth.begin" ||
    kind === "workspace.mcp.oauth.complete" ||
    kind.startsWith("workspace.schedule.");

export interface PlurnkActionCallbacks {
    readonly excerptChars?: number;
    readonly actorDirectory?: ActorDirectory;
    readonly peers?: Iterable<AcpPeer>;
    readonly withQuiescenceProbe?: <T>(run: () => Promise<T>) => Promise<T>;
    readonly onWorkspaceRenamed?: (workspaceId: number, name: string) => void;
    readonly onAuthStatusChanged?: () => void;
    readonly getCommandsGeneration?: (workspaceId: number) => number;
    readonly onWorkspaceCommandsChanged?: (workspaceId: number, prevGeneration?: number) => Promise<void> | void;
    readonly onSessionRewound?: (workspaceId: number, sessionId: number, cursorId: string) => void;
}

export const handlePlurnkAction = async (
    seam: ApplicationPort,
    origin: string,
    rawParams: unknown,
    peer: AcpPeer | undefined,
    notifyPeerSession: (peer: AcpPeer, sessionId: string, update: SessionUpdate) => void,
    callbacks?: PlurnkActionCallbacks,
    subject?: string | null,
    canDelegateActor = false,
    handle?: string,
    name?: string,
    passive = false,
    scopes?: readonly string[],
    extraClaims?: {
        readonly picture?: string;
        readonly locale?: string;
        readonly zoneinfo?: string;
    },
): Promise<unknown> => {
    if (!isRecord(rawParams) || typeof rawParams.kind !== "string") {
        const problem = Problems.create("acp", "invalid-params", 400, "_plurnk/action requires a string 'kind'.", {
            retryable: false,
        });
        throw new RequestError(-32602, problem.detail, { ...problem, problem });
    }
    const verifiedSubject = subject ?? peer?.subject ?? null;
    const verifiedHandle = handle ?? peer?.handle;
    const verifiedName = name ?? peer?.name;
    const verifiedPicture = extraClaims?.picture ?? peer?.picture;
    const verifiedLocale = extraClaims?.locale ?? peer?.locale;
    const verifiedZoneinfo = extraClaims?.zoneinfo ?? peer?.zoneinfo;
    const verifiedScopes = scopes ?? peer?.scopes;
    const delegationEnabled = canDelegateActor || peer?.canDelegateActor === true;
    const callerActor =
        typeof verifiedSubject === "string" && verifiedSubject.trim().length > 0
            ? (parseExteriorActor(verifiedSubject, "acp")?.uri ??
              `acp://${encodeURIComponent(verifiedSubject.trim())}`)
            : OWNER_ADDRESS;
    const kind = rawParams.kind;
    const evaluatedCaps = evaluatePrincipalCapabilities(verifiedScopes, {
        scopesSupported: seam.credentials.face()?.scopesSupported,
    });
    if (!evaluatedCaps.ok) {
        throw toRequestError({
            problem: createInsufficientScopeRefusal({
                domain: "acp",
                codePrefix: "acp",
                requiredScopes: evaluatedCaps.requiredScopes,
            }).problem,
        });
    }
    if (
        !evaluatedCaps.capabilities.acp &&
        !evaluatedCaps.capabilities.fullAuthority
    ) {
        const hasSessionCap = hasAnySessionAccess(evaluatedCaps.capabilities);
        const hasActorCap = hasAnyActorAccess(evaluatedCaps.capabilities);
        if (!hasSessionCap) {
            const allowedFilesAction = isAllowedFilesPrincipalAction(kind, evaluatedCaps.capabilities);
            const allowedActorAction = hasActorCap && isAllowedActorParticipantAction(kind);
            if (!allowedFilesAction && !allowedActorAction) {
                throw toRequestError({
                    problem: createInsufficientScopeRefusal({
                        domain: "acp",
                        codePrefix: "acp",
                        requiredScopes: ["acp"],
                    }).problem,
                });
            }
            if (allowedActorAction && !allowedFilesAction) {
                resolveCallerIdentity(seam, {
                    subject: verifiedSubject,
                    handle: verifiedHandle,
                    name: verifiedName,
                    picture: verifiedPicture,
                    locale: verifiedLocale,
                    zoneinfo: verifiedZoneinfo,
                    canDelegateActor: delegationEnabled,
                    scopes: verifiedScopes,
                });
            }
        }
        if (kind === "workspace.create" || kind.startsWith("service.")) {
            throw toRequestError({
                problem: createInsufficientScopeRefusal({
                    domain: "acp",
                    codePrefix: "acp",
                    requiredScopes: ["acp"],
                }).problem,
            });
        }
    }
    const params = isRecord(rawParams.params) ? rawParams.params : {};
    const sessionHint = typeof rawParams.sessionId === "string" && rawParams.sessionId.length > 0
        ? rawParams.sessionId
        : undefined;

    const builtin = BUILTIN_ACTIONS[kind];
    if (builtin !== undefined) {
        const validation = Validator.validateJsonSchemaInstance(builtin.inputSchema, params);
        if (!validation.valid) {
            const problem = Problems.create(
                "acp",
                "arguments-invalid",
                400,
                formatParameterRejection(kind, validation.errors),
                { errors: validation.errors, retryable: false },
            );
            throw new RequestError(-32602, problem.detail, { ...problem, problem });
        }
    }

    const builtinOutcome = await dispatchBuiltinAction({
        seam,
        origin,
        kind,
        rawParams,
        params,
        sessionHint,
        peer,
        notifyPeerSession,
        callbacks,
        callerActor,
        verifiedSubject,
        verifiedHandle,
        verifiedName,
        ...(verifiedPicture !== undefined ? { verifiedPicture } : {}),
        ...(verifiedLocale !== undefined ? { verifiedLocale } : {}),
        ...(verifiedZoneinfo !== undefined ? { verifiedZoneinfo } : {}),
        delegationEnabled,
        ...(verifiedScopes !== undefined ? { verifiedScopes } : {}),
        ...(callbacks?.actorDirectory !== undefined ? { actorDirectory: callbacks.actorDirectory } : {}),
        ...(callbacks?.peers !== undefined ? { peers: callbacks.peers } : {}),
    });
    if (builtinOutcome.handled) {
        return builtinOutcome.result;
    }

    const moduleActions = seam.listModuleActions?.() ?? [];
    const registered = moduleActions.find((a) => a.name === kind);
    if (!registered) {
        const problem = Problems.create(
            "acp",
            "unknown-action",
            404,
            `Unknown _plurnk/action kind '${kind}'.`,
            { retryable: false },
        );
        throw toRequestError({ problem });
    }

    const actionParams = (() => {
        if (registered.scope === "daemon" || !isRecord(registered.inputSchema)) {
            return params;
        }
        const schemaDeclares = (prop: string): boolean => {
            if (isRecord(registered.inputSchema.properties) && Object.hasOwn(registered.inputSchema.properties, prop)) {
                return true;
            }
            for (const branchKey of ["oneOf", "anyOf"] as const) {
                const branches = registered.inputSchema[branchKey];
                if (!Array.isArray(branches)) continue;
                for (const branch of branches) {
                    if (isRecord(branch) && isRecord(branch.properties) && Object.hasOwn(branch.properties, prop)) {
                        return true;
                    }
                }
            }
            return false;
        };
        const cleaned: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(params)) {
            if (Object.hasOwn(TARGET_PROPS, key) && !schemaDeclares(key)) {
                continue;
            }
            cleaned[key] = value;
        }
        return cleaned;
    })();

    if (isRecord(registered.inputSchema)) {
        const validation = Validator.validateJsonSchemaInstance(registered.inputSchema, actionParams);
        if (!validation.valid) {
            const problem = Problems.create(
                "acp",
                "arguments-invalid",
                400,
                formatParameterRejection(kind, validation.errors),
                { errors: validation.errors, retryable: false },
            );
            throw new RequestError(-32602, problem.detail, { ...problem, problem });
        }
    }

    if (registered.scope === "daemon") {
        if (!evaluatedCaps.capabilities.acp && !evaluatedCaps.capabilities.fullAuthority) {
            throw toRequestError({
                problem: createInsufficientScopeRefusal({
                    domain: "acp",
                    codePrefix: "acp",
                    requiredScopes: ["acp"],
                }).problem,
            });
        }
        const actionSubject =
            typeof verifiedSubject === "string" && verifiedSubject.trim().length > 0
                ? verifiedSubject.trim()
                : undefined;
        const callerIdentity = resolveCallerIdentity(seam, {
            subject: verifiedSubject,
            handle: verifiedHandle,
            name: verifiedName,
            picture: verifiedPicture,
            locale: verifiedLocale,
            zoneinfo: verifiedZoneinfo,
            canDelegateActor: delegationEnabled,
            scopes: verifiedScopes,
        });
        const actionResult = await seam.invokeModuleAction(kind, actionParams, {
            scope: "daemon",
            ...(actionSubject !== undefined ? { subject: actionSubject } : {}),
            ...(callerIdentity.actorProfile !== undefined ? { actor: callerIdentity.actorProfile } : {}),
            ...(verifiedScopes !== undefined ? { scopes: verifiedScopes } : {}),
            isAdmin: true,
        });
        if (peer !== undefined && peer.client !== null) {
            const elicitationSessionId = sessionHint ?? [...peer.sessions.values()][0]?.acpSessionId;
            if (
                kind === "service.mcp.oauth.begin" &&
                isRecord(actionResult) &&
                isRecord(actionResult.authorization) &&
                typeof actionResult.authorization.url === "string" &&
                elicitationSessionId !== undefined
            ) {
                const alias =
                    typeof actionResult.alias === "string"
                        ? actionResult.alias
                        : typeof params.alias === "string"
                          ? params.alias
                          : "mcp";
                void peer.client
                    .request(methods.client.elicitation.create, {
                        scope: "session",
                        sessionId: elicitationSessionId,
                        mode: "url",
                        elicitationId: `mcp-oauth:service:${alias}`,
                        url: actionResult.authorization.url,
                        message: `Authorize service MCP server '${alias}'`,
                    })
                    .catch(() => undefined);
            } else if (kind === "service.mcp.oauth.complete") {
                const alias =
                    isRecord(actionResult) && typeof actionResult.alias === "string"
                        ? actionResult.alias
                        : typeof params.alias === "string"
                          ? params.alias
                          : "mcp";
                void peer.client
                    .notify(methods.client.elicitation.complete, {
                        elicitationId: `mcp-oauth:service:${alias}`,
                    })
                    .catch(() => undefined);
            }
        }
        if (kind.includes(".env.") || kind === "service.config.set" || kind === "service.config.unset") {
            callbacks?.onAuthStatusChanged?.();
        }
        return actionResult;
    }

    const target = await resolveActionTarget(seam, rawParams, params, false);
    const wsTarget = workspaceScopeTarget(target.workspaceId, target.workspaceName);
    const isAdmin = isWorkspaceFullAuthority(evaluatedCaps.capabilities, wsTarget);
    const callerIdentity = resolveCallerIdentity(seam, {
        subject: verifiedSubject,
        handle: verifiedHandle,
        name: verifiedName,
        picture: verifiedPicture,
        locale: verifiedLocale,
        zoneinfo: verifiedZoneinfo,
        canDelegateActor: delegationEnabled,
        scopes: verifiedScopes,
    });
    const actionSubject =
        typeof verifiedSubject === "string" && verifiedSubject.trim().length > 0
            ? verifiedSubject.trim()
            : undefined;
    const isPersonalOAuthAction =
        (kind === "workspace.mcp.oauth.begin" || kind === "workspace.mcp.oauth.complete") &&
        seam.credentials.face() !== null &&
        actionSubject !== undefined;
    const hasPersonalOAuthAccess =
        isPersonalOAuthAction &&
        hasWorkspaceParticipantAccess(evaluatedCaps.capabilities, wsTarget) &&
        (evaluatedCaps.capabilities.mcpAll ||
            (typeof actionParams.alias === "string" &&
                (evaluatedCaps.capabilities.mcpServers.has(actionParams.alias) ||
                    evaluatedCaps.capabilities.mcpToolsByServer.has(actionParams.alias))));
    const hasScheduleParticipantAccess =
        kind.startsWith("workspace.schedule.") &&
        hasWorkspaceParticipantAccess(evaluatedCaps.capabilities, wsTarget);
    if (!isAdmin && !hasPersonalOAuthAccess && !hasScheduleParticipantAccess) {
        throw toRequestError({
            problem: createInsufficientScopeRefusal({
                domain: "acp",
                codePrefix: "acp",
                requiredScopes: [`acp:${target.workspaceId}`],
            }).problem,
        });
    }
    if (callbacks?.actorDirectory !== undefined) {
        await callbacks.actorDirectory.assertActorRosterAdmitted({
            workspaceId: target.workspaceId,
            actorId: callerIdentity.principalId,
            isFullWorkspaceAuthority: isAdmin,
            isDelegatedExteriorActor: callerIdentity.isDelegatedExteriorActor,
        });
        if (callerIdentity.claims !== undefined) {
            await callbacks.actorDirectory.autoUpsertActorClaims(target.workspaceId, callerIdentity.claims);
        }
    }
    if (
        passive &&
        (kind === "workspace.mcp.enable" || kind === "workspace.mcp.disable") &&
        seam.isWorkspaceResident?.(target.workspaceId) === false
    ) {
        return {
            status: 200,
            family: "mcp",
            alias: typeof actionParams.alias === "string" ? actionParams.alias : "",
            resident: false,
        };
    }
    const targetSessionId =
        sessionHint ??
        (target.hasSession
            ? formatSessionId(target.workspaceId, target.sessionName)
            : [...(peer?.sessions.values() ?? [])].find((s) => s.workspaceId === target.workspaceId)?.acpSessionId);
    if (peer !== undefined && peer.client !== null && targetSessionId !== undefined) {
        const preparation = seam.workspacePreparationStatus?.(target.workspaceId) ?? [];
        const activity = seam.workspaceDerivationStatus?.(target.workspaceId) ?? null;
        notifyPeerSession(peer, targetSessionId, {
            sessionUpdate: "_plurnk_telemetry",
            _meta: {
                plurnk: {
                    workspace: {
                        id: target.workspaceId,
                        preparation,
                        activity,
                    },
                },
            },
        });
    }
    const prevCommandsGen = callbacks?.getCommandsGeneration?.(target.workspaceId);
    const actionResult =
        registered.scope === "session"
            ? await seam.invokeModuleAction(kind, actionParams, {
                  scope: "session",
                  workspaceId: target.workspaceId,
                  sessionId: target.sessionId,
                  ...(actionSubject !== undefined ? { subject: actionSubject } : {}),
                  ...(callerIdentity.actorProfile !== undefined ? { actor: callerIdentity.actorProfile } : {}),
                  ...(verifiedScopes !== undefined ? { scopes: verifiedScopes } : {}),
                  isAdmin,
              })
            : await seam.invokeModuleAction(kind, actionParams, {
                  scope: "workspace",
                  workspaceId: target.workspaceId,
                  ...(actionSubject !== undefined ? { subject: actionSubject } : {}),
                  ...(callerIdentity.actorProfile !== undefined ? { actor: callerIdentity.actorProfile } : {}),
                  ...(verifiedScopes !== undefined ? { scopes: verifiedScopes } : {}),
                  isAdmin,
              });
    if (peer !== undefined && peer.client !== null) {
        if (
            kind === "workspace.mcp.oauth.begin" &&
            isRecord(actionResult) &&
            isRecord(actionResult.authorization) &&
            typeof actionResult.authorization.url === "string" &&
            targetSessionId !== undefined
        ) {
            const alias =
                typeof actionResult.alias === "string"
                    ? actionResult.alias
                    : typeof params.alias === "string"
                      ? params.alias
                      : "mcp";
            void peer.client
                .request(methods.client.elicitation.create, {
                    scope: "session",
                    sessionId: targetSessionId,
                    mode: "url",
                    elicitationId: `mcp-oauth:${target.workspaceId}:${alias}`,
                    url: actionResult.authorization.url,
                    message: `Authorize MCP server '${alias}'`,
                })
                .catch(() => undefined);
        } else if (kind === "workspace.mcp.oauth.complete") {
            const alias =
                isRecord(actionResult) && typeof actionResult.alias === "string"
                    ? actionResult.alias
                    : typeof params.alias === "string"
                      ? params.alias
                      : "mcp";
            void peer.client
                .notify(methods.client.elicitation.complete, {
                    elicitationId: `mcp-oauth:${target.workspaceId}:${alias}`,
                })
                .catch(() => undefined);
        }
        if (
            (kind.startsWith("workspace.skills.") ||
                kind.startsWith("workspace.mcp.") ||
                kind.startsWith("workspace.personas.")) &&
            !kind.endsWith(".list") &&
            !kind.endsWith(".discover") &&
            !kind.endsWith(".complete")
        ) {
            if (callbacks?.onWorkspaceCommandsChanged !== undefined) {
                await callbacks.onWorkspaceCommandsChanged(target.workspaceId, prevCommandsGen);
            } else {
                const availableCommands = await buildAvailableCommands(seam, target.workspaceId, {
                    includeSkills: peer.supportsSkillCommands === true,
                });
                const visited = new Set<string>();
                for (const s of peer.sessions.values()) {
                    if (s.workspaceId !== target.workspaceId || visited.has(s.acpSessionId)) continue;
                    visited.add(s.acpSessionId);
                    notifyPeerSession(peer, s.acpSessionId, {
                        sessionUpdate: "available_commands_update",
                        availableCommands,
                    });
                }
            }
        }
    }
    if (kind.includes(".env.")) {
        callbacks?.onAuthStatusChanged?.();
    }
    return actionResult;
};

export const executeSlashCommand = (
    seam: ApplicationPort,
    origin: string,
    bound: BoundSession,
    cmd: string,
    rest: string,
    peer: AcpPeer | undefined,
    notifyPeerSession: (peer: AcpPeer, sessionId: string, update: SessionUpdate) => void,
    callbacks?: PlurnkActionCallbacks,
    subject?: string | null,
    handle?: string,
    name?: string,
    scopes?: readonly string[],
): Promise<string> => {
    const verifiedSubject = subject ?? peer?.subject ?? null;
    const callerActor =
        typeof verifiedSubject === "string" && verifiedSubject.trim().length > 0
            ? (parseExteriorActor(verifiedSubject, "acp")?.uri ??
              `acp://${encodeURIComponent(verifiedSubject.trim())}`)
            : OWNER_ADDRESS;
    return runSlashCommand(
        (action) =>
            handlePlurnkAction(
                seam,
                origin,
                action,
                peer,
                notifyPeerSession,
                callbacks,
                subject,
                false,
                handle,
                name,
                false,
                scopes,
            ),
        bound,
        cmd,
        rest,
        async (cursorId) => {
            const report = await seam.rewindSession({
                workspaceId: bound.workspaceId,
                sessionId: bound.sessionId,
                actor: callerActor,
                cursorId,
            });
            callbacks?.onSessionRewound?.(bound.workspaceId, bound.sessionId, report.cursorId);
            return report;
        },
    );
};
