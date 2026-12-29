// {§acp-action-binding} {§acp-daemon-client} `_plurnk/action` router, schema validation, and module-action coordinator.

import { RequestError, methods, type SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    Validator,
    createInsufficientScopeRefusal,
    effectiveWorkspaceScheduleAccess,
    evaluatePrincipalCapabilities,
    formatExteriorActorInput,
    hasAnyActorAccess,
    hasAnySessionAccess,
    hasWorkspaceParticipantAccess,
    isAllowedFilesOnlyAcpAction,
    isDefaultExteriorActor,
    isRecord,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    parseExteriorActor,
    scimUserToActorProfile,
    type ExteriorActorInput,
    type ExteriorActorObject,
    type ExteriorActorProfile,
    type PrincipalCapabilities,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { ActorDirectory } from "./actors.ts";
import { buildAvailableCommands } from "./session-commands.ts";
import {
    OWNER_ADDRESS,
    assertPeerSessionCeiling,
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

const hasAnyEntriesOrFilesAccess = (capabilities: PrincipalCapabilities): boolean =>
    capabilities.filesAll !== "none" ||
    capabilities.filesByWorkspace.size > 0 ||
    capabilities.filesByWorkspaceName.size > 0 ||
    capabilities.entriesAll !== "none" ||
    capabilities.entriesByWorkspace.size > 0 ||
    capabilities.entriesByWorkspaceName.size > 0;

export const isAllowedFilesPrincipalAction = (
    kind: string,
    capabilities: PrincipalCapabilities,
): boolean =>
    isAllowedFilesOnlyAcpAction(kind) ||
    ((kind === "ping" ||
        kind === "discover" ||
        kind === "entry.write" ||
        kind === "entry.delete") &&
        hasAnyEntriesOrFilesAccess(capabilities));

const hasAnyScheduleAccess = (capabilities: PrincipalCapabilities): boolean =>
    capabilities.scheduleAll !== "none" ||
    capabilities.scheduleByWorkspace.size > 0 ||
    capabilities.scheduleByWorkspaceName.size > 0;

export const isAllowedSchedulePrincipalAction = (
    kind: string,
    capabilities: PrincipalCapabilities,
): boolean =>
    hasAnyScheduleAccess(capabilities) &&
    (kind === "ping" ||
        kind === "discover" ||
        kind === "workspace.list" ||
        kind.startsWith("workspace.schedule."));

export const isAllowedActorParticipantAction = (kind: string): boolean =>
    kind === "ping" ||
    kind === "discover" ||
    kind === "workspace.list" ||
    kind === "workspace.actors.list" ||
    kind === "workspace.personas.profiles" ||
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
    const rawMetaPlurnk =
        isRecord(rawParams._meta) && isRecord(rawParams._meta.plurnk)
            ? rawParams._meta.plurnk
            : undefined;
    const rawInputParams = isRecord(rawParams.params) ? rawParams.params : {};
    const rawDelegatedCandidate =
        rawParams.actor !== undefined
            ? rawParams.actor
            : rawParams.asActor !== undefined
              ? rawParams.asActor
              : rawMetaPlurnk?.actor !== undefined
                ? rawMetaPlurnk.actor
                : rawInputParams.asActor !== undefined
                  ? rawInputParams.asActor
                  : kind !== "workspace.actors.set" && rawInputParams.actor !== undefined
                    ? rawInputParams.actor
                    : undefined;
    let delegatedActor: ExteriorActorInput | undefined;
    if (rawDelegatedCandidate !== undefined && rawDelegatedCandidate !== null) {
        if (typeof rawDelegatedCandidate !== "string" && !isRecord(rawDelegatedCandidate)) {
            const problem = Problems.create(
                "acp",
                "actor-invalid",
                400,
                "_plurnk/action 'actor' must be a string or an object { id, handle?, name? }.",
                { retryable: false },
            );
            throw new RequestError(-32602, problem.detail, { ...problem, problem });
        }
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated structurally by parseExteriorActor below
        const candidateInput = rawDelegatedCandidate as unknown as ExteriorActorInput | ExteriorActorObject;
        const parsedCandidate = parseExteriorActor(candidateInput, "acp");
        if (parsedCandidate === null) {
            const problem = Problems.create(
                "acp",
                "actor-invalid",
                400,
                `Invalid exterior actor '${formatExteriorActorInput(candidateInput)}'.`,
                { retryable: false },
            );
            throw new RequestError(-32602, problem.detail, { ...problem, problem });
        }
        delegatedActor = candidateInput;
    }

    if (
        !evaluatedCaps.capabilities.acp &&
        !evaluatedCaps.capabilities.fullAuthority
    ) {
        const hasSessionCap = hasAnySessionAccess(evaluatedCaps.capabilities);
        const hasActorCap = hasAnyActorAccess(evaluatedCaps.capabilities);
        if (!hasSessionCap) {
            const allowedFilesAction = isAllowedFilesPrincipalAction(kind, evaluatedCaps.capabilities);
            const allowedScheduleAction = isAllowedSchedulePrincipalAction(kind, evaluatedCaps.capabilities);
            const allowedActorAction = hasActorCap && isAllowedActorParticipantAction(kind);
            if (!allowedFilesAction && !allowedScheduleAction && !allowedActorAction) {
                throw toRequestError({
                    problem: createInsufficientScopeRefusal({
                        domain: "acp",
                        codePrefix: "acp",
                        requiredScopes: ["acp"],
                    }).problem,
                });
            }
            if (allowedActorAction && !allowedFilesAction && !allowedScheduleAction) {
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
    if (delegatedActor !== undefined && (kind === "workspace.create" || kind.startsWith("service."))) {
        const problem = Problems.create(
            "acp",
            "actor-not-authorized",
            403,
            `Delegated exterior actor cannot invoke daemon action '${kind}'.`,
            { retryable: false },
        );
        throw new RequestError(-32000, problem.detail, { ...problem, problem });
    }
    const params: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawInputParams)) {
        if (key === "asActor") continue;
        if (key === "actor" && kind !== "workspace.actors.set") continue;
        params[key] = value;
    }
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
        ...(delegatedActor !== undefined ? { delegatedActor } : {}),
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
        if (delegatedActor !== undefined) {
            const problem = Problems.create(
                "acp",
                "actor-not-authorized",
                403,
                `Delegated exterior actor cannot invoke daemon action '${kind}'.`,
                { retryable: false },
            );
            throw new RequestError(-32000, problem.detail, { ...problem, problem });
        }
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
    const rawIsAdmin = isWorkspaceFullAuthority(evaluatedCaps.capabilities, wsTarget);
    const rawScheduleAccess = effectiveWorkspaceScheduleAccess(evaluatedCaps.capabilities, wsTarget);

    let effectiveIsAdmin = rawIsAdmin;
    let effectiveScheduleAccess = rawScheduleAccess;
    let effectiveSubject: string | undefined;
    let effectiveActorProfile: ExteriorActorProfile | undefined;

    if (delegatedActor !== undefined) {
        const hasWorkspaceAccess =
            rawIsAdmin ||
            hasWorkspaceParticipantAccess(evaluatedCaps.capabilities, wsTarget) ||
            rawScheduleAccess !== "none";
        if (!hasWorkspaceAccess) {
            throw toRequestError({
                problem: createInsufficientScopeRefusal({
                    domain: "acp",
                    codePrefix: "acp",
                    requiredScopes: [`acp:${target.workspaceId}`],
                }).problem,
            });
        }
        const delegatedIdentity = resolveCallerIdentity(
            seam,
            {
                subject: verifiedSubject,
                handle: verifiedHandle,
                name: verifiedName,
                picture: verifiedPicture,
                locale: verifiedLocale,
                zoneinfo: verifiedZoneinfo,
                canDelegateActor: delegationEnabled,
                scopes: verifiedScopes,
                wsTarget,
            },
            delegatedActor,
        );
        if (isDefaultExteriorActor(delegatedIdentity.principalId)) {
            const problem = Problems.create(
                "acp",
                "actor-invalid",
                400,
                `Delegated actor '${delegatedIdentity.principalId}' must be a non-default exterior actor.`,
                { retryable: false },
            );
            throw new RequestError(-32602, problem.detail, { ...problem, problem });
        }
        const isPersonalOAuthDelegation =
            (kind === "workspace.mcp.oauth.begin" || kind === "workspace.mcp.oauth.complete") &&
            (evaluatedCaps.capabilities.mcpAll ||
                (typeof actionParams.alias === "string" &&
                    (evaluatedCaps.capabilities.mcpServers.has(actionParams.alias) ||
                        evaluatedCaps.capabilities.mcpToolsByServer.has(actionParams.alias))));
        if (!kind.startsWith("workspace.schedule.") && !isPersonalOAuthDelegation) {
            const problem = Problems.create(
                "acp",
                "actor-not-authorized",
                403,
                `Actor '${delegatedIdentity.principalId}' is not authorized to invoke action '${kind}'.`,
                { retryable: false },
            );
            throw new RequestError(-32000, problem.detail, { ...problem, problem });
        }
        if (callbacks?.actorDirectory !== undefined) {
            await callbacks.actorDirectory.assertActorRosterAdmitted({
                workspaceId: target.workspaceId,
                actorId: delegatedIdentity.principalId,
                isFullWorkspaceAuthority: false,
                isDelegatedExteriorActor: true,
            });
            if (delegatedIdentity.claims !== undefined) {
                await callbacks.actorDirectory.autoUpsertActorClaims(
                    target.workspaceId,
                    delegatedIdentity.claims,
                );
            }
        }
        const rosterUser = await callbacks?.actorDirectory?.readActiveActor(
            target.workspaceId,
            delegatedIdentity.principalId,
        );
        const rosterProfile = rosterUser !== undefined ? scimUserToActorProfile(rosterUser) : undefined;
        const explicitHandleProvided =
            isRecord(delegatedActor) &&
            typeof delegatedActor.handle === "string" &&
            delegatedActor.handle.trim().length > 0;
        const explicitNameProvided =
            isRecord(delegatedActor) &&
            typeof delegatedActor.name === "string" &&
            delegatedActor.name.trim().length > 0;
        const baseProfile = delegatedIdentity.actorProfile ?? {
            id: delegatedIdentity.principalId,
            handle: delegatedIdentity.principalId,
        };
        const resolvedName = explicitNameProvided
            ? baseProfile.name
            : (rosterProfile?.name ?? baseProfile.name);
        const resolvedProfile: ExteriorActorProfile = {
            id: baseProfile.id,
            handle: explicitHandleProvided
                ? baseProfile.handle
                : (rosterProfile?.handle ?? baseProfile.handle),
            ...(resolvedName !== undefined ? { name: resolvedName } : {}),
        };
        effectiveIsAdmin = false;
        effectiveScheduleAccess = "none";
        effectiveSubject = resolvedProfile.id;
        effectiveActorProfile = resolvedProfile;
    } else {
        const callerIdentity = resolveCallerIdentity(seam, {
            subject: verifiedSubject,
            handle: verifiedHandle,
            name: verifiedName,
            picture: verifiedPicture,
            locale: verifiedLocale,
            zoneinfo: verifiedZoneinfo,
            canDelegateActor: delegationEnabled,
            scopes: verifiedScopes,
            wsTarget,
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
        const isScheduleReadOnlyAction =
            kind === "workspace.schedule.list" || kind === "workspace.schedule.discover";
        const isScheduleWriteCapabilityAction =
            kind === "workspace.schedule.add" ||
            kind === "workspace.schedule.replace" ||
            kind === "workspace.schedule.enable" ||
            kind === "workspace.schedule.disable" ||
            kind === "workspace.schedule.remove" ||
            kind === "workspace.schedule.status";
        const hasScheduleCapabilityAccess =
            (isScheduleReadOnlyAction &&
                (rawScheduleAccess === "read" || rawScheduleAccess === "write")) ||
            (isScheduleWriteCapabilityAction && rawScheduleAccess === "write");
        const hasParticipant = hasWorkspaceParticipantAccess(evaluatedCaps.capabilities, wsTarget);
        const hasScheduleParticipantAccess =
            kind.startsWith("workspace.schedule.") && hasParticipant;
        const hasSessionScopedModuleAccess =
            registered.scope === "session" &&
            target.hasSession &&
            hasParticipant &&
            !isWorkspaceActorOnlyPrincipal(evaluatedCaps.capabilities, wsTarget);
        if (hasSessionScopedModuleAccess && !rawIsAdmin) {
            assertPeerSessionCeiling(
                seam,
                verifiedScopes,
                wsTarget,
                target.sessionCapabilityScope,
                target.sessionName,
            );
        }
        if (
            !rawIsAdmin &&
            !hasPersonalOAuthAccess &&
            !hasScheduleCapabilityAccess &&
            !hasScheduleParticipantAccess &&
            !hasSessionScopedModuleAccess
        ) {
            const requiredScopes =
                rawScheduleAccess === "read" && isScheduleWriteCapabilityAction
                    ? [`schedule:write:${target.workspaceId}`]
                    : [`acp:${target.workspaceId}`];
            throw toRequestError({
                problem: createInsufficientScopeRefusal({
                    domain: "acp",
                    codePrefix: "acp",
                    requiredScopes,
                }).problem,
            });
        }
        if (callbacks?.actorDirectory !== undefined) {
            if (hasParticipant) {
                await callbacks.actorDirectory.assertActorRosterAdmitted({
                    workspaceId: target.workspaceId,
                    actorId: callerIdentity.principalId,
                    isFullWorkspaceAuthority: rawIsAdmin,
                    isDelegatedExteriorActor: callerIdentity.isDelegatedExteriorActor,
                });
                if (callerIdentity.claims !== undefined) {
                    await callbacks.actorDirectory.autoUpsertActorClaims(
                        target.workspaceId,
                        callerIdentity.claims,
                    );
                }
            } else if (!isDefaultExteriorActor(callerIdentity.principalId)) {
                const { actor: existing } = await callbacks.actorDirectory.inspectActor(
                    target.workspaceId,
                    callerIdentity.principalId,
                );
                if (existing?.active === false) {
                    const problem = Problems.create(
                        "acp",
                        "actor-not-authorized",
                        403,
                        `Actor '${callerIdentity.principalId}' is deactivated in this workspace.`,
                        { actor: callerIdentity.principalId, retryable: false },
                    );
                    throw new RequestError(-32000, problem.detail, { ...problem, problem });
                }
            }
        }
        effectiveSubject = actionSubject;
        effectiveActorProfile = callerIdentity.actorProfile;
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
    const effectiveScopes =
        delegatedActor !== undefined ? [`actor:${target.workspaceId}`] : verifiedScopes;
    const actionResult =
        registered.scope === "session"
            ? await seam.invokeModuleAction(kind, actionParams, {
                  scope: "session",
                  workspaceId: target.workspaceId,
                  sessionId: target.sessionId,
                  ...(effectiveSubject !== undefined ? { subject: effectiveSubject } : {}),
                  ...(effectiveActorProfile !== undefined ? { actor: effectiveActorProfile } : {}),
                  ...(effectiveScopes !== undefined ? { scopes: effectiveScopes } : {}),
                  isAdmin: effectiveIsAdmin,
                  scheduleAccess: effectiveScheduleAccess,
              })
            : await seam.invokeModuleAction(kind, actionParams, {
                  scope: "workspace",
                  workspaceId: target.workspaceId,
                  ...(effectiveSubject !== undefined ? { subject: effectiveSubject } : {}),
                  ...(effectiveActorProfile !== undefined ? { actor: effectiveActorProfile } : {}),
                  ...(effectiveScopes !== undefined ? { scopes: effectiveScopes } : {}),
                  isAdmin: effectiveIsAdmin,
                  scheduleAccess: effectiveScheduleAccess,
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
                kind.startsWith("workspace.personas.") ||
                kind.startsWith("session.skills.") ||
                kind.startsWith("session.mcp.")) &&
            !kind.endsWith(".list") &&
            !kind.endsWith(".discover") &&
            !kind.endsWith(".complete")
        ) {
            if (callbacks?.onWorkspaceCommandsChanged !== undefined) {
                await callbacks.onWorkspaceCommandsChanged(target.workspaceId, prevCommandsGen);
            } else {
                const visited = new Set<string>();
                for (const s of peer.sessions.values()) {
                    if (s.workspaceId !== target.workspaceId || visited.has(s.acpSessionId)) continue;
                    visited.add(s.acpSessionId);
                    const availableCommands = await buildAvailableCommands(seam, target.workspaceId, {
                        includeSkills: peer.supportsSkillCommands === true,
                        sessionId: s.sessionId,
                    });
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
