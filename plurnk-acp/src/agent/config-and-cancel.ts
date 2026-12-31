// {§acp-daemon-client} {§acp-action-binding} {§acp-overview} {§acp-proposal-resolve}
// Protocol initialization, auth, providers, `_plurnk/action`, config options, status/title, and cancellation handlers.

import {
    PROTOCOL_VERSION,
    RequestError,
    methods,
    type AgentApp,
    type AuthStatusResponse,
    type CancelTerminalResponse,
    type CancelToolCallResponse,
    type InitializeResponse,
    type ListProvidersResponse,
    type LogoutAuthResponse,
    type SessionOptionsResponse,
    type SessionStatusResponse,
    type SetSessionConfigOptionResponse,
    type SetSessionTitleResponse,
    type StateUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    evaluatePrincipalCapabilities,
    hasAnyActorAccess,
    hasAnySessionAccess,
    isRecord,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    lifecycleOfLoopStatus,
    selectSessionLoop,
} from "@plurnk/plurnk-contracts";
import { handlePlurnkAction } from "../actions.ts";
import { broadcastConfigOptionsUpdate } from "../events.ts";
import { attrRecord, readAllLogEntries } from "../log-entry-projection.ts";
import {
    applyConfigOption,
    isCommandAffectingConfigId,
    isWorkspaceScopedConfigId,
    resolveSessionOptions,
} from "../session-options.ts";
import {
    assertPeerSessionCeiling,
    assertPeerWorkspaceCeiling,
    assertPeerWorkspaceFullAuthority,
    buildAuthStatus,
    buildBackgroundWork,
    computeIsolatedActorId,
    evaluatePeerCapabilities,
    extractPlurnkMeta,
    isDescendantSession,
    lookupSessionTarget,
    resolveCallerIdentity,
    resolveCurrentAcpOwnerAddress,
    resolveSessionBinding,
    resolveWorkspace,
    throwAcpInsufficientScope,
    throwSessionNotFound,
    toRequestError,
    tryListProvidersAsync,
    workspaceScopeTarget,
} from "../sessions.ts";
import type { AgentPeerRuntime } from "./context.ts";
export const registerConfigAndCancelHandlers = (app: AgentApp, rt: AgentPeerRuntime): void => {
    const { peer, serviceVersion, actionCallbacks, notifyWorkspaceCommandsChanged } = rt;
        const {
            seam,
            opts,
            actorDirectory,
            peers,
            gates,
            optionSync,
            httpOrigin,
            requestSubject,
            requestHandle,
            requestName,
            requestPicture,
            requestLocale,
            requestZoneinfo,
            requestScopes,
            requestCanDelegateActor,
            requestPassive,
            notifyPeerSession,
            broadcastSessionUpdate,
        } = rt.host;

        const currentRequestIdentity = () => ({
            subject: requestSubject ? requestSubject(peer.subject) : (peer.subject ?? null),
            handle: requestHandle ? requestHandle(peer.handle) : peer.handle,
            name: requestName ? requestName(peer.name) : peer.name,
            picture: requestPicture ? requestPicture(peer.picture) : peer.picture,
            locale: requestLocale ? requestLocale(peer.locale) : peer.locale,
            zoneinfo: requestZoneinfo ? requestZoneinfo(peer.zoneinfo) : peer.zoneinfo,
            canDelegateActor:
                (requestCanDelegateActor
                    ? requestCanDelegateActor(peer.canDelegateActor)
                    : peer.canDelegateActor) === true,
        });

    app.onRequest(methods.agent.initialize, async (ctx): Promise<InitializeResponse> => {
        peer.client = ctx.client;
        peer.supportsSkillCommands =
            isRecord(ctx.params.capabilities) &&
            isRecord(ctx.params.capabilities.session) &&
            isRecord(ctx.params.capabilities.session.commands) &&
            isRecord(ctx.params.capabilities.session.commands.skill);
        peer.supportsRewind =
            isRecord(ctx.params.capabilities) &&
            isRecord(ctx.params.capabilities.session) &&
            isRecord(ctx.params.capabilities.session.rewind);
        peers.add(peer);
        const activeScopes = requestScopes ? requestScopes(peer.scopes) : peer.scopes;
        const evaluated = evaluatePrincipalCapabilities(activeScopes, {
            scopesSupported: seam.credentials.face()?.scopesSupported,
        });
        const fullAuthority =
            evaluated.ok && (evaluated.capabilities.acp || evaluated.capabilities.fullAuthority);
        const sessionAccess = evaluated.ok && hasAnySessionAccess(evaluated.capabilities);
        const actorAccess = !sessionAccess && evaluated.ok && hasAnyActorAccess(evaluated.capabilities);
        const anyWorkspaceAcp =
            fullAuthority ||
            (evaluated.ok &&
                (evaluated.capabilities.acpWorkspaces.size > 0 ||
                    evaluated.capabilities.acpWorkspaceNames.size > 0));
        const policy = seam.daemonPolicy?.(
            activeScopes !== undefined ? { scopes: activeScopes } : undefined,
        );
        const surfaces = fullAuthority ? (seam.listHttpSurfaces?.() ?? []) : [];
        const plurnkMeta = {
            ...(policy !== undefined ? { policy } : {}),
            ...(surfaces.length > 0 ? { surfaces } : {}),
        };
        return {
            protocolVersion: PROTOCOL_VERSION,
            info: {
                name: "@plurnk/plurnk-service",
                title: "PLURNK Service",
                version: serviceVersion,
            },
            capabilities: sessionAccess
                ? {
                      session: {
                          prompt: {
                              image: {},
                              audio: {},
                              embeddedContext: {},
                              skill: { inline: {} },
                          },
                          ...(anyWorkspaceAcp ? { mcp: { acp: {} } } : {}),
                          archive: {},
                          delete: {},
                          fork: {},
                          options: {},
                          status: {},
                          title: {},
                          ...(anyWorkspaceAcp && policy?.projectRoot !== "none"
                              ? { additionalDirectories: {} }
                              : {}),
                          systemPrompt: {},
                      },
                      auth: { status: {} },
                      providers: {},
                  }
                : actorAccess
                  ? {
                        session: {
                            prompt: {
                                image: {},
                                audio: {},
                                embeddedContext: {},
                                skill: { inline: {} },
                            },
                            status: {},
                        },
                        auth: { status: {} },
                    }
                  : {},
            ...(Object.keys(plurnkMeta).length > 0 ? { _meta: { plurnk: plurnkMeta } } : {}),
        };
    });

    app.onRequest(methods.agent.auth.status, async (ctx): Promise<AuthStatusResponse> => {
        peer.client = ctx.client;
        const status = buildAuthStatus(seam);
        peer.lastAuthStatusJson = JSON.stringify(status);
        return status;
    });

    app.onRequest(methods.agent.auth.logout, async (ctx): Promise<LogoutAuthResponse> => {
        peer.client = ctx.client;
        if (peer.subject !== null && peer.subject !== undefined && peer.closeTransport !== undefined) {
            const close = peer.closeTransport;
            setImmediate(() => close());
        }
        return {};
    });

    app.onRequest(methods.agent.providers.list, async (ctx): Promise<ListProvidersResponse> => {
        peer.client = ctx.client;
        try {
            const activeScopes = rt.activeScopes();
            const peerCaps = evaluatePeerCapabilities(seam, activeScopes);
            const rawMeta = isRecord(ctx.params) && isRecord(ctx.params._meta) && isRecord(ctx.params._meta.plurnk)
                ? ctx.params._meta.plurnk
                : undefined;
            const rawWsId = rawMeta?.workspaceId;
            const rawWsName = rawMeta?.workspace ?? rawMeta?.workspaceName;
            let workspaceId: number | undefined;
            if (rawWsId !== undefined || rawWsName !== undefined) {
                if (rawWsId !== undefined && (typeof rawWsId !== "number" || !Number.isSafeInteger(rawWsId) || rawWsId < 1)) {
                    throw RequestError.invalidParams({ detail: "_meta.plurnk.workspaceId must be a positive integer." });
                }
                if (rawWsName !== undefined && (typeof rawWsName !== "string" || rawWsName.trim().length === 0)) {
                    throw RequestError.invalidParams({ detail: "_meta.plurnk.workspace must be a non-empty string." });
                }
                const resolved = await resolveWorkspace(
                    seam,
                    undefined,
                    typeof rawWsId === "number" ? rawWsId : undefined,
                    typeof rawWsName === "string" ? rawWsName.trim() : undefined,
                    false,
                );
                assertPeerWorkspaceCeiling(
                    seam,
                    activeScopes,
                    workspaceScopeTarget(resolved.workspaceId, resolved.workspaceName),
                );
                workspaceId = resolved.workspaceId;
            } else if (!peerCaps.acp && !peerCaps.fullAuthority && !peerCaps.sessionAll) {
                const firstBound = [...peer.sessions.values()][0];
                if (firstBound !== undefined) {
                    assertPeerWorkspaceCeiling(
                        seam,
                        activeScopes,
                        workspaceScopeTarget(firstBound.workspaceId, firstBound.workspaceName),
                    );
                    workspaceId = firstBound.workspaceId;
                } else {
                    throwAcpInsufficientScope(["acp", "session"]);
                }
            }
            const providers = await seam.listProviders(
                workspaceId === undefined ? undefined : { workspaceId },
            );
            return {
                providers: providers.aliases.map((a) => ({
                    providerId: a.alias,
                    supported: [a.provider],
                    required: false,
                    ...(a.active
                        ? {
                              current: {
                                  apiType: a.provider,
                                  baseUrl: `plurnk://${a.provider}/${a.model}`,
                              },
                          }
                        : {}),
                    _meta: { plurnk: { ...a } },
                })),
            };
        } catch (err) {
            throw toRequestError(err);
        }
    });

    app.onRequest(
        "_plurnk/action",
        (raw) => raw,
        async (ctx) => {
            peer.client = ctx.client;
            try {
                const reqId = currentRequestIdentity();
                return await handlePlurnkAction(
                    seam,
                    httpOrigin(),
                    ctx.params,
                    peer,
                    notifyPeerSession,
                    actionCallbacks,
                    reqId.subject,
                    reqId.canDelegateActor,
                    reqId.handle,
                    reqId.name,
                    requestPassive?.() === true,
                    requestScopes ? requestScopes(peer.scopes) : peer.scopes,
                    {
                        ...(reqId.picture !== undefined ? { picture: reqId.picture } : {}),
                        ...(reqId.locale !== undefined ? { locale: reqId.locale } : {}),
                        ...(reqId.zoneinfo !== undefined ? { zoneinfo: reqId.zoneinfo } : {}),
                    },
                );
            } catch (err) {
                throw toRequestError(err);
            }
        },
    );

    app.onRequest(methods.agent.session.options, async (ctx): Promise<SessionOptionsResponse> => {
        peer.client = ctx.client;
        try {
            return await resolveSessionOptions(seam, ctx.params, {
                includeSkills: peer.supportsSkillCommands === true,
                scopes: rt.activeScopes(),
            });
        } catch (err) {
            throw toRequestError(err);
        }
    });

    app.onRequest(methods.agent.session.status, async (ctx): Promise<SessionStatusResponse> => {
        peer.client = ctx.client;
        try {
            const activeScopes = rt.activeScopes();
            const plurnkMeta = extractPlurnkMeta(ctx.params._meta);
            const target = await lookupSessionTarget(
                seam,
                ctx.params.sessionId,
                undefined,
                ctx.params._meta,
                activeScopes,
                { allowActorParticipant: true },
            );
            const wsTarget = workspaceScopeTarget(target.workspaceId, target.workspaceName);
            const peerCaps = evaluatePeerCapabilities(seam, activeScopes);
            const callerIdentity = resolveCallerIdentity(
                seam,
                {
                    ...currentRequestIdentity(),
                    scopes: activeScopes,
                    wsTarget,
                },
                plurnkMeta.actor,
            );
            if (actorDirectory !== undefined) {
                await actorDirectory.assertActorRosterAdmitted({
                    workspaceId: target.workspaceId,
                    actorId: callerIdentity.principalId,
                    isFullWorkspaceAuthority: isWorkspaceFullAuthority(peerCaps, wsTarget),
                    isDelegatedExteriorActor: callerIdentity.isDelegatedExteriorActor,
                });
            }
            const isolatedActorId = computeIsolatedActorId(
                peerCaps,
                wsTarget,
                target.session.visibility,
                callerIdentity.principalId,
            );
            let isOpen = false;
            for (const p of peers) {
                for (const bound of p.sessions.values()) {
                    if (bound.workspaceId === target.workspaceId && bound.sessionId === target.session.id) {
                        isOpen = true;
                        break;
                    }
                }
                if (isOpen) break;
            }
            if (!isOpen) {
                return { status: "saved" };
            }
            const [loops, proposals, interactions, workspaceSessions, streams] = await Promise.all([
                seam.listSessionLoops({ workspaceId: target.workspaceId, sessionId: target.session.id }),
                isolatedActorId !== undefined ? Promise.resolve([]) : seam.pendingProposals(target.workspaceId),
                seam.pendingClientInteractions(target.workspaceId),
                seam.listSessions(target.workspaceId),
                isolatedActorId !== undefined
                    ? Promise.resolve([])
                    : seam.readStreams({ workspaceId: target.workspaceId, sessionId: target.session.id }),
            ]);
            const hasPendingProposal =
                isolatedActorId === undefined &&
                proposals.some(
                    (p) =>
                        p.disposition.decision === "review" &&
                        (p.sessionId === target.session.id ||
                            isDescendantSession(workspaceSessions, p.sessionId, target.session.id)),
                );
            const hasPendingInteraction = interactions.some((i) => {
                const matchesSession =
                    i.sessionId === target.session.id ||
                    (isolatedActorId === undefined &&
                        isDescendantSession(workspaceSessions, i.sessionId, target.session.id));
                if (!matchesSession) return false;
                return isolatedActorId === undefined || i.targetActor?.id === isolatedActorId;
            });
            const activeLoop = selectSessionLoop(loops);
            const lifecycle = activeLoop !== null ? lifecycleOfLoopStatus(activeLoop.status) : "idle";
            const background =
                isolatedActorId !== undefined
                    ? []
                    : buildBackgroundWork(
                          target.workspaceId,
                          target.session.id,
                          streams,
                          workspaceSessions,
                          proposals,
                          interactions,
                      );
            const state: StateUpdate =
                hasPendingProposal || hasPendingInteraction
                    ? { state: "requires_action", background }
                    : lifecycle === "running" || lifecycle === "queued"
                      ? { state: "running", background }
                      : {
                            state: "idle",
                            background,
                        };
            return { status: "open", state };
        } catch (err) {
            throw toRequestError(err);
        }
    });

    app.onRequest(methods.agent.session.setTitle, async (ctx): Promise<SetSessionTitleResponse> => {
        peer.client = ctx.client;
        try {
            const rawTitle: unknown = ctx.params.title;
            if (typeof rawTitle !== "string" || rawTitle.trim().length === 0) {
                const problem = Problems.create(
                    "acp",
                    "session-title-invalid",
                    400,
                    "Session title must be a non-empty string.",
                );
                throw new RequestError(-32602, `${problem.detail} (session-title-invalid)`, { ...problem, problem });
            }
            const target = await lookupSessionTarget(
                seam,
                ctx.params.sessionId,
                undefined,
                ctx.params._meta,
                rt.activeScopes(),
            );
            const previousTitle = target.session.title ?? null;
            const updated = await seam.setSessionTitle({
                workspaceId: target.workspaceId,
                sessionId: target.session.id,
                title: rawTitle.trim(),
            });
            if (previousTitle === updated.title) {
                rt.host.broadcastSessionUpdate(target.workspaceId, target.session.id, (s) => [
                    {
                        sessionId: s.acpSessionId,
                        update: {
                            sessionUpdate: "session_info_update",
                            title: updated.title,
                        },
                    },
                ]);
            }
            return { title: updated.title };
        } catch (err) {
            throw toRequestError(err);
        }
    });

    app.onRequest(
        methods.agent.session.setConfigOption,
        async (ctx): Promise<SetSessionConfigOptionResponse> => {
            peer.client = ctx.client;
            try {
                const hasMetaWorkspace =
                    isRecord(ctx.params._meta) &&
                    isRecord(ctx.params._meta.plurnk) &&
                    (ctx.params._meta.plurnk.workspace !== undefined ||
                        ctx.params._meta.plurnk.workspaceName !== undefined ||
                        ctx.params._meta.plurnk.workspaceId !== undefined ||
                        ctx.params._meta.plurnk.projectRoot !== undefined);
                const activeScopes = rt.activeScopes();
                const cachedBound = !hasMetaWorkspace ? peer.sessions.get(ctx.params.sessionId) : undefined;
                if (cachedBound !== undefined) {
                    assertPeerSessionCeiling(
                        seam,
                        activeScopes,
                        workspaceScopeTarget(cachedBound.workspaceId, cachedBound.workspaceName),
                        cachedBound.capabilityScope,
                        cachedBound.sessionName,
                    );
                }
                if (cachedBound === undefined && !hasMetaWorkspace && peer.closedSessions?.has(ctx.params.sessionId) === true) {
                    throwSessionNotFound(ctx.params.sessionId);
                }
                const bound = cachedBound
                    ?? (await resolveSessionBinding(
                        seam,
                        httpOrigin(),
                        peer,
                        ctx.params.sessionId,
                        undefined,
                        hasMetaWorkspace,
                        ctx.params._meta,
                        opts.historyPageChars,
                        activeScopes,
                        {
                            ...(actorDirectory !== undefined ? { actorDirectory } : {}),
                            peers,
                            requestIdentity: currentRequestIdentity(),
                        },
                    ));
                if (isWorkspaceScopedConfigId(ctx.params.configId, seam)) {
                    assertPeerWorkspaceFullAuthority(
                        seam,
                        activeScopes,
                        workspaceScopeTarget(bound.workspaceId, bound.workspaceName),
                    );
                }
                const prevConfigGen = optionSync.configGeneration(bound.workspaceId);
                const prevCommandsGen = optionSync.commandsGeneration(bound.workspaceId);
                const configOptions = await applyConfigOption(
                    seam,
                    bound,
                    ctx.params.configId,
                    ctx.params.value,
                    ctx.params.type,
                );
                const workspaceScoped = isWorkspaceScopedConfigId(ctx.params.configId, seam);
                const commandsChanged = isCommandAffectingConfigId(ctx.params.configId);
                const providerCatalog = await tryListProvidersAsync(seam, bound.workspaceId);
                const modelInfo = await seam.readSessionModel({
                    workspaceId: bound.workspaceId,
                    sessionId: bound.sessionId,
                });
                const statusMeta = {
                    plurnk: {
                        workspace: {
                            id: bound.workspaceId,
                            name: bound.workspaceName,
                            projectRoot: bound.projectRoot,
                            projectLabel: bound.projectLabel,
                        },
                        status: {
                            model: modelInfo.model,
                            childModel: modelInfo.childModel,
                        },
                        ...(providerCatalog.aliases !== null ? { providers: providerCatalog.aliases } : {}),
                    },
                };
                if (optionSync.configGeneration(bound.workspaceId) > prevConfigGen) {
                    await optionSync.flush(bound.workspaceId);
                } else {
                    await broadcastConfigOptionsUpdate(
                        seam,
                        peers,
                        notifyPeerSession,
                        bound.workspaceId,
                        workspaceScoped ? null : bound.sessionId,
                        {
                            prebuilt: {
                                sessionId: bound.sessionId,
                                configOptions,
                                modelInfo,
                            },
                        },
                    );
                }
                if (commandsChanged) {
                    if (optionSync.commandsGeneration(bound.workspaceId) > prevCommandsGen) {
                        await optionSync.flush(bound.workspaceId);
                    } else {
                        await notifyWorkspaceCommandsChanged(bound.workspaceId);
                    }
                }
                return { configOptions, _meta: statusMeta };
            } catch (err) {
                throw toRequestError(err);
            }
        },
    );

    app.onRequest(methods.agent.terminal.cancel, async (ctx): Promise<CancelTerminalResponse> => {
        peer.client = ctx.client;
        try {
            const target = await lookupSessionTarget(
                seam,
                ctx.params.sessionId,
                undefined,
                ctx.params._meta,
                rt.activeScopes(),
            );
            const rawTerminalId = typeof ctx.params.terminalId === "string" ? ctx.params.terminalId : "";
            const match = /^term:([1-9]\d*)$/u.exec(rawTerminalId);
            if (match === null) {
                throw RequestError.invalidParams({
                    detail: `Terminal '${rawTerminalId}' is unknown, has already exited, or is not cancellable.`,
                });
            }
            const entryId = Number(match[1]);
            const cancelled = await seam.cancelStream({
                workspaceId: target.workspaceId,
                sessionId: target.session.id,
                entryId,
            });
            if (!cancelled) {
                throw RequestError.invalidParams({
                    detail: `Terminal '${rawTerminalId}' is unknown, has already exited, or is not cancellable.`,
                });
            }
            return {};
        } catch (err) {
            throw toRequestError(err);
        }
    });

    app.onRequest(methods.agent.toolCall.cancel, async (ctx): Promise<CancelToolCallResponse> => {
        peer.client = ctx.client;
        try {
            const activeScopes = rt.activeScopes();
            const plurnkMeta = extractPlurnkMeta(ctx.params._meta);
            const target = await lookupSessionTarget(
                seam,
                ctx.params.sessionId,
                undefined,
                ctx.params._meta,
                activeScopes,
                { allowActorParticipant: true },
            );
            const wsTarget = workspaceScopeTarget(target.workspaceId, target.workspaceName);
            const peerCaps = evaluatePeerCapabilities(seam, activeScopes);
            const actorOnly = isWorkspaceActorOnlyPrincipal(peerCaps, wsTarget);
            const callerIdentity = resolveCallerIdentity(
                seam,
                {
                    ...currentRequestIdentity(),
                    scopes: activeScopes,
                    wsTarget,
                },
                plurnkMeta.actor,
            );
            if (actorDirectory !== undefined) {
                await actorDirectory.assertActorRosterAdmitted({
                    workspaceId: target.workspaceId,
                    actorId: callerIdentity.principalId,
                    isFullWorkspaceAuthority: isWorkspaceFullAuthority(peerCaps, wsTarget),
                    isDelegatedExteriorActor: callerIdentity.isDelegatedExteriorActor,
                });
            }
            const isolatedActorId = computeIsolatedActorId(
                peerCaps,
                wsTarget,
                target.session.visibility,
                callerIdentity.principalId,
            );
            const toolCallId = typeof ctx.params.toolCallId === "string" ? ctx.params.toolCallId : "";
            if (toolCallId.length === 0) {
                throw RequestError.invalidParams({ detail: "toolCallId must be a non-empty string." });
            }

            const interactionMatch = /^(?:int|interaction):([1-9]\d*)$/u.exec(toolCallId);
            if (actorOnly && interactionMatch === null) {
                throwAcpInsufficientScope([`acp:${target.workspaceId}`, `session:${target.workspaceId}`]);
            }
            if (interactionMatch !== null) {
                const interactionId = Number(interactionMatch[1]);
                const pendingInteractions = await seam.pendingClientInteractions(target.workspaceId);
                const matchedInteraction = pendingInteractions.find(
                    (i) => i.interactionId === interactionId && i.sessionId === target.session.id,
                );
                if (matchedInteraction === undefined) {
                    throw RequestError.invalidParams({
                        detail: `Tool call '${toolCallId}' is unknown, already final, or not cancellable.`,
                    });
                }
                if (
                    isolatedActorId !== undefined &&
                    matchedInteraction.targetActor?.id !== isolatedActorId
                ) {
                    const problem = Problems.create(
                        "acp",
                        "actor-not-authorized",
                        403,
                        `Actor '${isolatedActorId}' is not authorized to cancel interaction '${toolCallId}'.`,
                    );
                    throw new RequestError(-32000, problem.detail, { ...problem, problem });
                }
                gates.cancelSessionGates(target.workspaceId, target.session.id);
                const interactionOwner = await resolveCurrentAcpOwnerAddress(
                    seam,
                    target.workspaceId,
                    matchedInteraction.sessionId,
                    matchedInteraction.recipient,
                );
                await seam.resolveClientInteraction(
                    interactionId,
                    { action: "cancel" },
                    { workspaceId: target.workspaceId, address: interactionOwner },
                );
                broadcastSessionUpdate(target.workspaceId, target.session.id, (s) => [
                    {
                        sessionId: s.acpSessionId,
                        update: {
                            sessionUpdate: "tool_call_update",
                            toolCallId,
                            status: "cancelled",
                            capabilities: { cancel: null },
                            _meta: {
                                plurnk: {
                                    interaction: matchedInteraction,
                                    ...(matchedInteraction.targetActor !== undefined
                                        ? {
                                              actor: matchedInteraction.targetActor.handle,
                                              actorProfile: matchedInteraction.targetActor,
                                          }
                                        : {}),
                                },
                            },
                        },
                    },
                ]);
                return {};
            }

            if (isolatedActorId !== undefined) {
                throwAcpInsufficientScope([`acp:${target.workspaceId}`]);
            }

            const pendingProposals = await seam.pendingProposals(target.workspaceId);
            const matchedProposal = pendingProposals.find(
                (p) =>
                    p.sessionId === target.session.id &&
                    p.coordinate === toolCallId &&
                    p.disposition.decision === "review",
            );
            if (matchedProposal !== undefined) {
                const proposalOwner = await resolveCurrentAcpOwnerAddress(
                    seam,
                    target.workspaceId,
                    matchedProposal.sessionId,
                    matchedProposal.owner,
                );
                await seam.resolveProposal(
                    matchedProposal.logEntryId,
                    { decision: "cancel" },
                    { workspaceId: target.workspaceId, address: proposalOwner },
                );
                gates.cancelProposalIfSettled(target.workspaceId, matchedProposal.logEntryId, "cancelled");
                broadcastSessionUpdate(target.workspaceId, target.session.id, (s) => [
                    {
                        sessionId: s.acpSessionId,
                        update: {
                            sessionUpdate: "tool_call_update",
                            toolCallId,
                            status: "cancelled",
                            capabilities: { cancel: null },
                        },
                    },
                ]);
                return {};
            }

            const streamCancelled = await seam.cancelStream({
                workspaceId: target.workspaceId,
                sessionId: target.session.id,
                coordinate: toolCallId,
            });
            if (streamCancelled) {
                broadcastSessionUpdate(target.workspaceId, target.session.id, (s) => [
                    {
                        sessionId: s.acpSessionId,
                        update: {
                            sessionUpdate: "tool_call_update",
                            toolCallId,
                            status: "cancelled",
                            capabilities: { cancel: null },
                        },
                    },
                ]);
                return {};
            }

            const logRows = await readAllLogEntries(seam, {
                workspaceId: target.workspaceId,
                sessionId: target.session.id,
            });
            const matchedRow = logRows.find(
                (r) =>
                    `${r.loopSeq}/${r.turnSeq}/${r.sequence}` === toolCallId &&
                    (r.op === "work" || r.op === "fork"),
            );
            if (matchedRow !== undefined) {
                const attrs = attrRecord(matchedRow.attrs);
                const childSessionName = typeof attrs?.session === "string" ? attrs.session : null;
                if (childSessionName !== null) {
                    const workspaceSessions = await seam.listSessions(target.workspaceId);
                    const childSession = workspaceSessions.find((s) => s.name === childSessionName);
                    if (
                        childSession !== undefined &&
                        (childSession.lifecycle === "running" ||
                            childSession.lifecycle === "queued" ||
                            childSession.lifecycle === "parked")
                    ) {
                        await seam.cancelSession({
                            workspaceId: target.workspaceId,
                            sessionId: childSession.id,
                            reason: `Cancelled tool call '${toolCallId}' by ACP client`,
                        });
                        broadcastSessionUpdate(target.workspaceId, target.session.id, (s) => [
                            {
                                sessionId: s.acpSessionId,
                                update: {
                                    sessionUpdate: "tool_call_update",
                                    toolCallId,
                                    status: "cancelled",
                                    capabilities: { cancel: null },
                                },
                            },
                        ]);
                        return {};
                    }
                }
            }

            throw RequestError.invalidParams({
                detail: `Tool call '${toolCallId}' is unknown, already final, or not cancellable.`,
            });
        } catch (err) {
            throw toRequestError(err);
        }
    });

    app.onNotification(methods.agent.session.cancel, async (ctx) => {
        const activeScopes = rt.activeScopes();
        const evaluated = evaluatePrincipalCapabilities(activeScopes, {
            scopesSupported: seam.credentials.face()?.scopesSupported,
        });
        if (!evaluated.ok || !hasAnySessionAccess(evaluated.capabilities)) {
            return;
        }
        const plurnkMeta = extractPlurnkMeta(ctx.params._meta);
        const cachedBound = peer.sessions.get(ctx.params.sessionId);
        let bound = cachedBound;
        if (bound !== undefined) {
            if (bound.isolatedActorId !== undefined) {
                return;
            }
            try {
                assertPeerSessionCeiling(
                    seam,
                    activeScopes,
                    workspaceScopeTarget(bound.workspaceId, bound.workspaceName),
                    bound.capabilityScope,
                    bound.sessionName,
                );
            } catch {
                return;
            }
        } else {
            bound = await resolveSessionBinding(
                seam,
                httpOrigin(),
                peer,
                ctx.params.sessionId,
                undefined,
                false,
                undefined,
                opts.historyPageChars,
                activeScopes,
                {
                    ...(actorDirectory !== undefined ? { actorDirectory } : {}),
                    peers,
                    requestIdentity: currentRequestIdentity(),
                },
            ).catch(() => undefined);
            if (bound?.isolatedActorId !== undefined) {
                return;
            }
        }
        if (bound === undefined) return;
        await seam.cancelSession({
            workspaceId: bound.workspaceId,
            sessionId: bound.sessionId,
            reason: plurnkMeta.reason ?? "Cancelled by ACP client",
        });
    });
};
