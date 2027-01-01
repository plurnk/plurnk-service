// {§acp-daemon-client} {§acp-history-window} {§acp-overview}
// Session lifecycle handlers: `session/new`, `session/resume`, `session/list`, `session/archive`,
// `session/unarchive`, `session/delete`, `session/fork`, and `session/close`.

import { isAbsolute } from "node:path";
import {
    RequestError,
    methods,
    type AgentApp,
    type ArchiveSessionResponse,
    type CloseSessionResponse,
    type DeleteSessionResponse,
    type ForkSessionResponse,
    type ListSessionsResponse,
    type NewSessionResponse,
    type ResumeSessionResponse,
    type RewindSessionResponse,
    type SessionUpdate,
    type UnarchiveSessionResponse,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    extractExteriorActorId,
    isDefaultExteriorActor,
    isRecord,
    isWorkspaceActorOnlyPrincipal,
    lifecycleOfLoopStatus,
    parseExteriorActor,
    selectSessionLoop,
} from "@plurnk/plurnk-contracts";
import { broadcastConfigOptionsUpdate } from "../events.ts";
import { projectInboxItems, readActorLogEntries, readAllLogEntries } from "../log-entry-projection.ts";
import { parseReplayCursorId, type ReplayCursor } from "../replay.ts";
import SessionTranslator from "../SessionTranslator.ts";
import { buildAvailableCommands } from "../session-commands.ts";
import {
    applyAdditionalDirectories,
    applyInitialConfigOptions,
    buildConfigOptions,
    isCommandAffectingConfigId,
    isWorkspaceScopedConfigId,
} from "../session-options.ts";
import { listSessionsOverview, parseOverviewRequest } from "../session-overview.ts";
import {
    OWNER_ADDRESS,
    applyAcpMcpServers,
    applySystemPrompt,
    assertPeerSessionCeiling,
    assertPeerWorkspaceFullAuthority,
    assertSinglePortSecurity,
    buildBackgroundWork,
    buildSessionDescendants,
    evaluatePeerCapabilities,
    extractPlurnkMeta,
    formatSessionId,
    isDescendantSession,
    lookupSessionTarget,
    parseRequestedSessionScope,
    resolveSessionBinding,
    selectBoundSessionForTarget,
    throwAcpInsufficientScope,
    toRequestError,
    tryListProvidersAsync,
    workspaceScopeTarget,
    type BoundSession,
} from "../sessions.ts";
import { toAcpCost, toAcpCumulativeUsage } from "../translator/UsageAndNotice.ts";
import {
    cancelSubtreeWork,
    emitCancelledIdleBeforeUnbind,
    evictSessionPromptIdempotency,
    removeBoundSubtree,
    toEpochMs,
    type AgentPeerRuntime,
} from "./context.ts";

export const registerSessionLifecycleHandlers = (app: AgentApp, rt: AgentPeerRuntime): void => {
    const { peer, mcpBridge, notifyWorkspaceCommandsChanged } = rt;
    const {
        seam,
        opts,
        actorDirectory,
        peers,
        gates,
        optionSync,
        promptIdempotency,
        httpOrigin,
        requestSubject,
        requestHandle,
        requestName,
        requestPicture,
        requestLocale,
        requestZoneinfo,
        requestCanDelegateActor,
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

    const bindingOptions = () => ({
        ...(actorDirectory !== undefined ? { actorDirectory } : {}),
        peers,
        requestIdentity: currentRequestIdentity(),
    });

    const findActiveSubtreeSessionIds = async (
        workspaceId: number,
        subtreeIds: ReadonlySet<number>,
    ): Promise<Set<number>> => {
        const active = new Set<number>();
        await Promise.all(
            [...subtreeIds].map(async (sid) => {
                const loops = await seam.listSessionLoops({ workspaceId, sessionId: sid }).catch(() => []);
                const current = selectSessionLoop(loops);
                const lifecycle = current !== null ? lifecycleOfLoopStatus(current.status) : "idle";
                if (lifecycle === "running" || lifecycle === "queued" || lifecycle === "parked") {
                    active.add(sid);
                }
            }),
        );
        return active;
    };

    app.onRequest(methods.agent.session.new, async (ctx): Promise<NewSessionResponse> => {
        peer.client = ctx.client;
        try {
            assertSinglePortSecurity(ctx.params);
            if (
                ctx.params.cwd !== undefined &&
                ctx.params.cwd !== null &&
                (typeof ctx.params.cwd !== "string" || !isAbsolute(ctx.params.cwd))
            ) {
                throw RequestError.invalidParams({
                    detail: `session/new 'cwd' must be an absolute path, got '${ctx.params.cwd}'.`,
                });
            }
            const activeScopes = rt.activeScopes();
            const bound = await resolveSessionBinding(
                seam,
                httpOrigin(),
                peer,
                undefined,
                ctx.params.cwd,
                true,
                ctx.params._meta,
                opts.historyPageChars,
                activeScopes,
                bindingOptions(),
            );
            peer.closedSessions?.delete(bound.acpSessionId);
            peer.closedSessions?.delete(formatSessionId(bound.workspaceId, bound.sessionName));
            const hasAdditionalDirs =
                Array.isArray(ctx.params.additionalDirectories) && ctx.params.additionalDirectories.length > 0;
            const hasMcpServers =
                Array.isArray(ctx.params.mcpServers) && ctx.params.mcpServers.length > 0;
            const hasWorkspaceScopedOptions =
                Array.isArray(ctx.params.configOptions) &&
                ctx.params.configOptions.some(
                    (opt) =>
                        isRecord(opt) &&
                        typeof opt.configId === "string" &&
                        isWorkspaceScopedConfigId(opt.configId, seam),
                );
            if (hasAdditionalDirs || hasMcpServers || hasWorkspaceScopedOptions) {
                assertPeerWorkspaceFullAuthority(
                    seam,
                    activeScopes,
                    workspaceScopeTarget(bound.workspaceId, bound.workspaceName),
                );
            }
            peer.suppressInitialOptionUpdates = (peer.suppressInitialOptionUpdates ?? 0) + 1;
            try {
                await applyAdditionalDirectories(
                    seam,
                    bound.workspaceId,
                    bound.projectRoot,
                    ctx.params.additionalDirectories,
                );
                await applyAcpMcpServers(
                    seam,
                    mcpBridge,
                    ctx.client,
                    bound.workspaceId,
                    ctx.params.mcpServers,
                );
                await applySystemPrompt(
                    seam,
                    bound.workspaceId,
                    bound.sessionId,
                    bound.sessionName,
                    ctx.params.systemPrompt,
                );
                await applyInitialConfigOptions(seam, bound, ctx.params.configOptions);
            } finally {
                peer.suppressInitialOptionUpdates = Math.max(0, (peer.suppressInitialOptionUpdates ?? 1) - 1);
            }
            const providerCatalog = await tryListProvidersAsync(seam, bound.workspaceId);
            const [configOptions, availableCommands, modelInfo, spend] = await Promise.all([
                buildConfigOptions(seam, bound.workspaceId, bound.sessionId),
                buildAvailableCommands(seam, bound.workspaceId, {
                    includeSkills: peer.supportsSkillCommands === true,
                    sessionId: bound.sessionId,
                }),
                seam.readSessionModel({ workspaceId: bound.workspaceId, sessionId: bound.sessionId }),
                seam.sessionAccounting({ workspaceId: bound.workspaceId, sessionId: bound.sessionId }),
            ]);
            const isOperatorPeer = peer.subject === null || peer.subject === undefined || isDefaultExteriorActor(peer.subject);
            if (isOperatorPeer) {
                for (const notice of seam.configurationNotices(bound.workspaceId)) {
                    for (const { update } of bound.translator.notice(notice)) {
                        notifyPeerSession(peer, bound.acpSessionId, update);
                    }
                }
            }
            if (providerCatalog.problem !== null) {
                notifyPeerSession(peer, bound.acpSessionId, {
                    sessionUpdate: "notice",
                    severity: "error",
                    title: providerCatalog.problem.title,
                    description: providerCatalog.problem.detail,
                    _meta: { plurnk: { problem: providerCatalog.problem } },
                });
            }
            return {
                sessionId: bound.acpSessionId,
                configOptions,
                availableCommands,
                _meta: {
                    plurnk: {
                        sessionId: bound.sessionId,
                        workspace: {
                            id: bound.workspaceId,
                            name: bound.workspaceName,
                            projectRoot: bound.projectRoot,
                            projectLabel: bound.projectLabel,
                            preparation: seam.workspacePreparationStatus(bound.workspaceId),
                            activity: seam.workspaceDerivationStatus(bound.workspaceId),
                        },
                        session: {
                            id: bound.sessionId,
                            name: bound.sessionName,
                            persona: bound.persona ?? null,
                            capabilityScope: bound.capabilityScope,
                            visibility: bound.visibility,
                        },
                        status: {
                            model: modelInfo.model,
                            childModel: modelInfo.childModel,
                            spend,
                        },
                        ...(providerCatalog.aliases !== null ? { providers: providerCatalog.aliases } : {}),
                    },
                },
            };
        } catch (err) {
            throw toRequestError(err);
        }
    });

    app.onRequest(methods.agent.session.resume, async (ctx): Promise<ResumeSessionResponse> => {
        peer.client = ctx.client;
        let heldBound: BoundSession | undefined;
        try {
            assertSinglePortSecurity(ctx.params);
            const rawReplayFrom = ctx.params.replayFrom;
            let shouldReplay = false;
            let resumeCursor: ReplayCursor | undefined;
            if (rawReplayFrom !== undefined && rawReplayFrom !== null) {
                if (isRecord(rawReplayFrom) && rawReplayFrom.type === "start") {
                    shouldReplay = true;
                } else if (isRecord(rawReplayFrom) && rawReplayFrom.type === "_plurnk_cursor") {
                    const parsed =
                        typeof rawReplayFrom.cursorId === "string"
                            ? parseReplayCursorId(rawReplayFrom.cursorId)
                            : null;
                    if (parsed === null) {
                        throw new RequestError(
                            -32602,
                            "Malformed _plurnk_cursor replayFrom; expected { type: \"_plurnk_cursor\", cursorId: \"<before|after>:<L>/<T>/<S>\" }.",
                        );
                    }
                    shouldReplay = true;
                    resumeCursor = parsed;
                } else {
                    throw new RequestError(
                        -32602,
                        "Unsupported or malformed replayFrom cursor; only { type: \"start\" }, { type: \"_plurnk_cursor\", cursorId }, or null is supported.",
                    );
                }
            }
            const activeScopes = rt.activeScopes();
            const bound = await resolveSessionBinding(
                seam,
                httpOrigin(),
                peer,
                ctx.params.sessionId,
                ctx.params.cwd,
                false,
                ctx.params._meta,
                opts.historyPageChars,
                activeScopes,
                bindingOptions(),
            );
            const wsTarget = workspaceScopeTarget(bound.workspaceId, bound.workspaceName);
            const peerCaps = evaluatePeerCapabilities(seam, activeScopes);
            const actorOnly = isWorkspaceActorOnlyPrincipal(peerCaps, wsTarget);
            const hasAdditionalDirs =
                Array.isArray(ctx.params.additionalDirectories) && ctx.params.additionalDirectories.length > 0;
            const hasMcpServers =
                Array.isArray(ctx.params.mcpServers) && ctx.params.mcpServers.length > 0;
            const hasSystemPrompt =
                ctx.params.systemPrompt !== undefined && ctx.params.systemPrompt !== null;
            const hasConfigOptions =
                Array.isArray(ctx.params.configOptions) && ctx.params.configOptions.length > 0;
            const hasWorkspaceScopedOptions =
                Array.isArray(ctx.params.configOptions) &&
                ctx.params.configOptions.some(
                    (opt) =>
                        isRecord(opt) &&
                        typeof opt.configId === "string" &&
                        isWorkspaceScopedConfigId(opt.configId, seam),
                );
            if (actorOnly && (hasAdditionalDirs || hasMcpServers || hasSystemPrompt || hasConfigOptions)) {
                throwAcpInsufficientScope([`acp:${bound.workspaceId}`, `session:${bound.workspaceId}`]);
            }
            if (!actorOnly && (hasAdditionalDirs || hasMcpServers || hasWorkspaceScopedOptions)) {
                assertPeerWorkspaceFullAuthority(seam, activeScopes, wsTarget);
            }
            peer.closedSessions?.delete(ctx.params.sessionId);
            peer.closedSessions?.delete(bound.acpSessionId);
            peer.closedSessions?.delete(formatSessionId(bound.workspaceId, bound.sessionName));
            if (shouldReplay) {
                bound.heldUpdates = [];
                heldBound = bound;
            }
            const prevConfigGen = optionSync.configGeneration(bound.workspaceId);
            const prevCommandsGen = optionSync.commandsGeneration(bound.workspaceId);
            let optionsApplied = false;
            if (!actorOnly) {
                peer.suppressInitialOptionUpdates = (peer.suppressInitialOptionUpdates ?? 0) + 1;
                try {
                    await applyAdditionalDirectories(
                        seam,
                        bound.workspaceId,
                        bound.projectRoot,
                        ctx.params.additionalDirectories,
                    );
                    await applyAcpMcpServers(
                        seam,
                        mcpBridge,
                        ctx.client,
                        bound.workspaceId,
                        ctx.params.mcpServers,
                    );
                    await applySystemPrompt(
                        seam,
                        bound.workspaceId,
                        bound.sessionId,
                        bound.sessionName,
                        ctx.params.systemPrompt,
                    );
                    optionsApplied = await applyInitialConfigOptions(seam, bound, ctx.params.configOptions);
                } finally {
                    peer.suppressInitialOptionUpdates = Math.max(0, (peer.suppressInitialOptionUpdates ?? 1) - 1);
                }
            }

            const resumeMeta = extractPlurnkMeta(ctx.params._meta);
            const isolatedActorId = bound.isolatedActorId;
            const useWindow =
                !shouldReplay ||
                resumeMeta.window === true ||
                resumeMeta.historyLoops !== undefined ||
                resumeMeta.historyPageChars !== undefined;
            const effectiveHistoryLoops = resumeMeta.historyLoops ?? opts.historyLoops;
            const providerCatalog = isolatedActorId !== undefined ? { aliases: null, problem: null } : await tryListProvidersAsync(seam, bound.workspaceId);
            const [entries, inbox, openMessages, loops, proposals, interactions, workspaceSessions, configOptions, rawAvailableCommands, modelInfo, spend, streams, budget] = await Promise.all([
                isolatedActorId !== undefined && resumeCursor === undefined
                    ? readActorLogEntries(seam, {
                          workspaceId: bound.workspaceId,
                          sessionId: bound.sessionId,
                          actor: isolatedActorId,
                          targetLoops: useWindow ? effectiveHistoryLoops + 1 : opts.historyLoops + 1,
                      })
                    : readAllLogEntries(seam, {
                          workspaceId: bound.workspaceId,
                          sessionId: bound.sessionId,
                          ...(resumeCursor !== undefined
                              ? { afterLoopSeq: resumeCursor.loopSeq - 1 }
                              : useWindow
                                ? { lastLoops: effectiveHistoryLoops + 1 }
                                : {}),
                      }),
                seam.readInbox({ workspaceId: bound.workspaceId, sessionId: bound.sessionId }),
                seam.readOpenMessages({ workspaceId: bound.workspaceId, sessionId: bound.sessionId }),
                seam.listSessionLoops({ workspaceId: bound.workspaceId, sessionId: bound.sessionId }),
                isolatedActorId !== undefined ? Promise.resolve([]) : seam.pendingProposals(bound.workspaceId),
                seam.pendingClientInteractions(bound.workspaceId),
                seam.listSessions(bound.workspaceId),
                isolatedActorId !== undefined
                    ? Promise.resolve([])
                    : buildConfigOptions(seam, bound.workspaceId, bound.sessionId),
                buildAvailableCommands(seam, bound.workspaceId, {
                    includeSkills: peer.supportsSkillCommands === true,
                    sessionId: bound.sessionId,
                }),
                isolatedActorId !== undefined
                    ? Promise.resolve({ model: null, childModel: null })
                    : seam.readSessionModel({ workspaceId: bound.workspaceId, sessionId: bound.sessionId }),
                isolatedActorId !== undefined
                    ? Promise.resolve(null)
                    : seam.sessionAccounting({ workspaceId: bound.workspaceId, sessionId: bound.sessionId }),
                isolatedActorId !== undefined
                    ? Promise.resolve([])
                    : seam.readStreams({ workspaceId: bound.workspaceId, sessionId: bound.sessionId }),
                isolatedActorId !== undefined
                    ? Promise.resolve(null)
                    : seam.sessionGauge({ workspaceId: bound.workspaceId, sessionId: bound.sessionId }),
            ]);
            const availableCommands =
                actorOnly || isolatedActorId !== undefined
                    ? rawAvailableCommands
                          .filter((c) => c.type === "skill")
                          .map((c) => ({ type: "skill" as const, name: c.name, description: c.description }))
                    : rawAvailableCommands;

            if (optionsApplied) {
                if (optionSync.configGeneration(bound.workspaceId) > prevConfigGen) {
                    await optionSync.flush(bound.workspaceId);
                } else {
                    const hasWorkspaceScoped =
                        ctx.params.configOptions?.some((entry) => isWorkspaceScopedConfigId(entry.configId, seam)) ===
                        true;
                    await broadcastConfigOptionsUpdate(
                        seam,
                        peers,
                        notifyPeerSession,
                        bound.workspaceId,
                        hasWorkspaceScoped ? null : bound.sessionId,
                        {
                            excludePeer: peer,
                            prebuilt: {
                                sessionId: bound.sessionId,
                                configOptions,
                                modelInfo,
                            },
                        },
                    );
                }
                if (
                    ctx.params.configOptions?.some((entry) => isCommandAffectingConfigId(entry.configId)) === true
                ) {
                    if (optionSync.commandsGeneration(bound.workspaceId) > prevCommandsGen) {
                        await optionSync.flush(bound.workspaceId);
                    } else {
                        await notifyWorkspaceCommandsChanged(bound.workspaceId, peer);
                    }
                }
            }

            if (
                resumeCursor !== undefined &&
                !entries.some(
                    (r) =>
                        r.loopSeq === resumeCursor.loopSeq &&
                        r.turnSeq === resumeCursor.turnSeq &&
                        r.sequence === resumeCursor.sequence,
                )
            ) {
                throw new RequestError(
                    -32602,
                    `Cursor '${resumeCursor.raw}' does not exist in this session.`,
                );
            }

            const replayed = SessionTranslator.replay(bound.translator, entries, inbox, {
                ...(useWindow
                    ? {
                          historyLoops: effectiveHistoryLoops,
                          historyPageChars: resumeMeta.historyPageChars ?? opts.historyPageChars,
                      }
                    : {}),
                ...(resumeCursor !== undefined ? { fromCursor: resumeCursor } : {}),
                ...(isolatedActorId !== undefined
                    ? {
                          projection: "messages" as const,
                          actor: isolatedActorId,
                          strictActorId: true,
                      }
                    : resumeMeta.projection !== undefined
                      ? { projection: resumeMeta.projection }
                      : {}),
                openStreamTargets: isolatedActorId !== undefined ? new Set() : new Set(streams.map((s) => s.target)),
            });

            const heldUpdates = bound.heldUpdates;
            bound.heldUpdates = undefined;
            heldBound = undefined;

            const replayedChildCompleteSent = new Set<string>();
            if (shouldReplay) {
                const openedWholeEntities = new Set<string>();
                for (const { update } of replayed) {
                    if (
                        (update.sessionUpdate === "user_message_chunk" ||
                            update.sessionUpdate === "agent_message_chunk" ||
                            update.sessionUpdate === "agent_thought_chunk") &&
                        typeof update.messageId === "string" &&
                        update.messageId.length > 0
                    ) {
                        const wholeKind =
                            update.sessionUpdate === "user_message_chunk"
                                ? "user_message"
                                : update.sessionUpdate === "agent_message_chunk"
                                  ? "agent_message"
                                  : "agent_thought";
                        const entityKey = `${wholeKind}:${update.messageId}`;
                        if (!openedWholeEntities.has(entityKey)) {
                            openedWholeEntities.add(entityKey);
                            if (isolatedActorId !== undefined && wholeKind !== "agent_thought") {
                                bound.deliveredMessageIds ??= new Set();
                                bound.deliveredMessageIds.add(update.messageId);
                            }
                            const wholeUpdate: SessionUpdate =
                                wholeKind === "user_message"
                                    ? { sessionUpdate: "user_message", messageId: update.messageId, content: [] }
                                    : wholeKind === "agent_message"
                                      ? { sessionUpdate: "agent_message", messageId: update.messageId, content: [] }
                                      : { sessionUpdate: "agent_thought", messageId: update.messageId, content: [] };
                            notifyPeerSession(peer, bound.acpSessionId, wholeUpdate);
                        }
                    } else if (
                        update.sessionUpdate === "user_message" ||
                        update.sessionUpdate === "agent_message" ||
                        update.sessionUpdate === "agent_thought"
                    ) {
                        if (typeof update.messageId === "string" && update.messageId.length > 0) {
                            openedWholeEntities.add(`${update.sessionUpdate}:${update.messageId}`);
                        }
                    }
                    notifyPeerSession(peer, bound.acpSessionId, update);
                    if (update.sessionUpdate === "subagent_update" && typeof update.sessionId === "string") {
                        replayedChildCompleteSent.add(update.sessionId);
                    }
                }
                for (const childAcpId of replayedChildCompleteSent) {
                    notifyPeerSession(peer, childAcpId, { sessionUpdate: "replay_complete" });
                }
                notifyPeerSession(peer, bound.acpSessionId, { sessionUpdate: "replay_complete" });
                if (heldUpdates !== undefined) {
                    for (const heldUpdate of heldUpdates) {
                        notifyPeerSession(peer, bound.acpSessionId, heldUpdate);
                    }
                }
            }

            const resumedSessionRow = workspaceSessions.find((w) => w.id === bound.sessionId);
            const resumedTitle =
                typeof resumedSessionRow?.title === "string" && resumedSessionRow.title.length > 0
                    ? resumedSessionRow.title
                    : `${bound.workspaceName}#${bound.sessionName}`;
            notifyPeerSession(peer, bound.acpSessionId, {
                sessionUpdate: "session_info_update",
                title: resumedTitle,
            });

            const isOperatorPeer =
                isolatedActorId === undefined &&
                (peer.subject === null || peer.subject === undefined || isDefaultExteriorActor(peer.subject));
            if (isOperatorPeer) {
                for (const notice of seam.configurationNotices(bound.workspaceId)) {
                    for (const { update } of bound.translator.notice(notice)) {
                        notifyPeerSession(peer, bound.acpSessionId, update);
                    }
                }
            }
            if (isolatedActorId === undefined && providerCatalog.problem !== null) {
                notifyPeerSession(peer, bound.acpSessionId, {
                    sessionUpdate: "notice",
                    severity: "error",
                    title: providerCatalog.problem.title,
                    description: providerCatalog.problem.detail,
                    _meta: { plurnk: { problem: providerCatalog.problem } },
                });
            }

            const activeGates = gates.activeForWorkspace(bound.workspaceId);
            const proposalMap = new Map(proposals.map((p) => [p.logEntryId, p]));
            const interactionMap = new Map(interactions.map((i) => [i.interactionId, i]));
            for (const activeGate of activeGates) {
                if (isolatedActorId === undefined && activeGate.kind === "proposal" && activeGate.proposal !== undefined) {
                    proposalMap.set(activeGate.proposal.logEntryId, activeGate.proposal);
                } else if (activeGate.kind === "interaction" && activeGate.interaction !== undefined) {
                    interactionMap.set(activeGate.interaction.interactionId, activeGate.interaction);
                }
            }
            const mergedProposals = isolatedActorId !== undefined ? [] : [...proposalMap.values()];
            const mergedInteractions = [...interactionMap.values()];

            const sessionProposals =
                isolatedActorId !== undefined
                    ? []
                    : mergedProposals.filter(
                          (p) =>
                              p.disposition.decision === "review" &&
                              selectBoundSessionForTarget(peer, bound.workspaceId, p.sessionId, workspaceSessions) === bound,
                      );
            const sessionInteractions = mergedInteractions.filter((i) => {
                if (isolatedActorId !== undefined) {
                    return i.sessionId === bound.sessionId && i.targetActor?.id === isolatedActorId;
                }
                return selectBoundSessionForTarget(peer, bound.workspaceId, i.sessionId, workspaceSessions) === bound;
            });

            const activeLoop = selectSessionLoop(loops);
            const lifecycle = activeLoop !== null ? lifecycleOfLoopStatus(activeLoop.status) : "idle";
            const hasPendingAction = sessionProposals.length > 0 || sessionInteractions.length > 0;
            const resumeBackground =
                isolatedActorId !== undefined
                    ? []
                    : buildBackgroundWork(
                          bound.workspaceId,
                          bound.sessionId,
                          streams,
                          workspaceSessions,
                          mergedProposals,
                          mergedInteractions,
                      );
            bound.background = resumeBackground;

            const replayedTerminals = new Set<string>();
            const replayedSubagents = new Set<string>();
            if (shouldReplay) {
                for (const { update } of replayed) {
                    if (update.sessionUpdate === "terminal_update" && typeof update.terminalId === "string") {
                        replayedTerminals.add(update.terminalId);
                    } else if (update.sessionUpdate === "subagent_update" && typeof update.sessionId === "string") {
                        replayedSubagents.add(update.sessionId);
                    }
                }
            }
            const announcedSubagents = new Set<number>();
            for (const bg of resumeBackground) {
                if (bg.type === "terminal" && typeof bg.terminalId === "string" && !replayedTerminals.has(bg.terminalId)) {
                    const bgMeta = isRecord(bg._meta) ? bg._meta : undefined;
                    notifyPeerSession(peer, bound.acpSessionId, {
                        sessionUpdate: "terminal_update",
                        terminalId: bg.terminalId,
                        capabilities: { cancel: {} },
                        ...(bgMeta !== undefined ? { _meta: bgMeta } : {}),
                    });
                } else if (bg.type === "subagent" && typeof bg.sessionId === "string" && !replayedSubagents.has(bg.sessionId)) {
                    const bgMeta = isRecord(bg._meta) ? bg._meta : undefined;
                    const plurnkRec = bgMeta !== undefined && isRecord(bgMeta.plurnk) ? bgMeta.plurnk : null;
                    const childId = typeof plurnkRec?.id === "number" ? plurnkRec.id : null;
                    const childName = typeof plurnkRec?.name === "string" ? plurnkRec.name : bg.sessionId;
                    const childHasGate =
                        childId !== null &&
                        (sessionProposals.some((p) => p.sessionId === childId) ||
                            sessionInteractions.some((i) => i.sessionId === childId));
                    if (childId !== null) {
                        announcedSubagents.add(childId);
                    }
                    notifyPeerSession(peer, bound.acpSessionId, {
                        sessionUpdate: "subagent_update",
                        sessionId: bg.sessionId,
                        title: childName,
                        capabilities: { cancel: {} },
                        state: childHasGate ? { state: "requires_action" } : { state: "running" },
                        ...(bgMeta !== undefined ? { _meta: bgMeta } : {}),
                    });
                    if (shouldReplay && !replayedChildCompleteSent.has(bg.sessionId)) {
                        replayedChildCompleteSent.add(bg.sessionId);
                        notifyPeerSession(peer, bg.sessionId, { sessionUpdate: "replay_complete" });
                    }
                }
            }

            if (isolatedActorId === undefined) {
                const resumeCumulativeUsage = spend !== null ? toAcpCumulativeUsage(spend) : null;
                const resumeCost = toAcpCost(spend);
                const resumeUsed =
                    budget !== null ? (budget.contextTokens ?? budget.curationWeight ?? null) : null;
                const resumeSize =
                    budget !== null ? (budget.contextCapacity ?? budget.curationBudget ?? null) : null;
                const hasCalibratedBudget = resumeUsed !== null && resumeSize !== null && resumeSize > 0;
                const hasSettledTokens =
                    resumeCumulativeUsage !== null &&
                    (resumeCumulativeUsage.totalTokens > 0 ||
                        (isRecord(spend) && Array.isArray(spend.requests) && spend.requests.length > 0));
                if (hasCalibratedBudget || hasSettledTokens || (resumeCost !== undefined && resumeCost.amount > 0)) {
                    notifyPeerSession(peer, bound.acpSessionId, {
                        sessionUpdate: "usage_update",
                        ...(hasCalibratedBudget ? { used: resumeUsed, size: resumeSize } : {}),
                        ...(resumeCost !== undefined ? { cost: resumeCost } : {}),
                        ...(resumeCumulativeUsage !== null ? { cumulativeUsage: resumeCumulativeUsage } : {}),
                        _meta: {
                            plurnk: {
                                ...(budget !== null ? { budget } : {}),
                                ...(spend !== null ? { status: { spend } } : {}),
                            },
                        },
                    });
                }
            }

            const currentState: SessionUpdate = hasPendingAction
                ? { sessionUpdate: "state_update", state: "requires_action", background: resumeBackground }
                : lifecycle === "running" || lifecycle === "queued"
                  ? { sessionUpdate: "state_update", state: "running", background: resumeBackground }
                  : lifecycle === "parked" && activeLoop !== null
                    ? {
                          sessionUpdate: "state_update",
                          state: "running",
                          background: resumeBackground,
                          _meta: {
                              plurnk: {
                                  status: {
                                      lifecycle: "parked",
                                      loopId: activeLoop.id,
                                      loopSeq: activeLoop.sequence,
                                      packetCount: activeLoop.packetCount,
                                      waitUntil: activeLoop.waitUntil ?? null,
                                  },
                                  notice: {
                                      source: "engine:lifecycle",
                                      kind: "loop_status",
                                      level: "info",
                                      status: 202,
                                      loopId: activeLoop.id,
                                      loopSeq: activeLoop.sequence,
                                      packetCount: activeLoop.packetCount,
                                      ...(activeLoop.waitUntil !== null ? { waitUntil: activeLoop.waitUntil } : {}),
                                      ...(activeLoop.claimedAt !== null ? { claimedAt: toEpochMs(activeLoop.claimedAt) } : {}),
                                  },
                              },
                          },
                      }
                    : {
                          sessionUpdate: "state_update",
                          state: "idle",
                          background: resumeBackground,
                      };

            notifyPeerSession(peer, bound.acpSessionId, currentState);

            for (const proposal of sessionProposals) {
                if (proposal.sessionId !== bound.sessionId && !announcedSubagents.has(proposal.sessionId)) {
                    announcedSubagents.add(proposal.sessionId);
                    const childRow = workspaceSessions.find((w) => w.id === proposal.sessionId);
                    const childName = childRow?.name ?? proposal.session ?? String(proposal.sessionId);
                    notifyPeerSession(peer, bound.acpSessionId, {
                        sessionUpdate: "subagent_update",
                        sessionId: formatSessionId(bound.workspaceId, childName),
                        title: childName,
                        capabilities: { cancel: {} },
                        state: { state: "requires_action" },
                        _meta: {
                            plurnk: {
                                id: proposal.sessionId,
                                name: childName,
                                ...(childRow !== undefined
                                    ? {
                                          parentSessionId: childRow.parentSessionId,
                                          kind: childRow.kind,
                                          lifecycle: childRow.lifecycle,
                                      }
                                    : {}),
                            },
                        },
                    });
                }
                const gate = gates.openOrGet(bound.workspaceId, proposal.sessionId, "proposal", proposal);
                gates.dispatchToPeer(gate, peer, bound, seam, peers, notifyPeerSession, broadcastSessionUpdate);
            }
            for (const interaction of sessionInteractions) {
                if (interaction.sessionId !== bound.sessionId && !announcedSubagents.has(interaction.sessionId)) {
                    announcedSubagents.add(interaction.sessionId);
                    const childRow = workspaceSessions.find((w) => w.id === interaction.sessionId);
                    const childName = childRow?.name ?? String(interaction.sessionId);
                    notifyPeerSession(peer, bound.acpSessionId, {
                        sessionUpdate: "subagent_update",
                        sessionId: formatSessionId(bound.workspaceId, childName),
                        title: childName,
                        capabilities: { cancel: {} },
                        state: { state: "requires_action" },
                        _meta: {
                            plurnk: {
                                id: interaction.sessionId,
                                name: childName,
                                ...(childRow !== undefined
                                    ? {
                                          parentSessionId: childRow.parentSessionId,
                                          kind: childRow.kind,
                                          lifecycle: childRow.lifecycle,
                                      }
                                    : {}),
                            },
                        },
                    });
                }
                const gate = gates.openOrGet(bound.workspaceId, interaction.sessionId, "interaction", undefined, interaction);
                gates.dispatchToPeer(gate, peer, bound, seam, peers, notifyPeerSession, broadcastSessionUpdate);
            }

            const refLoop = activeLoop ?? loops.at(-1) ?? null;
            const resumeOrigin = httpOrigin();
            const projectedInbox = projectInboxItems(
                inbox,
                bound.acpSessionId,
                resumeOrigin,
                bound.workspaceId,
                bound.sessionId,
            );
            const projectedOpenMessages = projectInboxItems(
                openMessages,
                bound.acpSessionId,
                resumeOrigin,
                bound.workspaceId,
                bound.sessionId,
            );
            const matchesIsolatedItem = (item: (typeof projectedInbox)[number]): boolean =>
                isolatedActorId === undefined ||
                item.actorProfile?.id === isolatedActorId ||
                extractExteriorActorId(item.path) === isolatedActorId;

            if (isolatedActorId !== undefined) {
                return {
                    configOptions,
                    availableCommands,
                    _meta: {
                        plurnk: {
                            sessionId: bound.sessionId,
                            workspace: {
                                id: bound.workspaceId,
                                name: bound.workspaceName,
                            },
                            session: {
                                id: bound.sessionId,
                                name: bound.sessionName,
                                visibility: bound.visibility,
                            },
                            status: {
                                lifecycle,
                                descendants: [],
                                inbox: projectedInbox.filter(matchesIsolatedItem),
                                openMessages: projectedOpenMessages.filter(matchesIsolatedItem),
                            },
                            history: replayed.history,
                        },
                    },
                };
            }

            return {
                configOptions,
                availableCommands,
                _meta: {
                    plurnk: {
                        sessionId: bound.sessionId,
                        workspace: {
                            id: bound.workspaceId,
                            name: bound.workspaceName,
                            projectRoot: bound.projectRoot,
                            projectLabel: bound.projectLabel,
                            preparation: seam.workspacePreparationStatus(bound.workspaceId),
                            activity: seam.workspaceDerivationStatus(bound.workspaceId),
                        },
                        session: {
                            id: bound.sessionId,
                            name: bound.sessionName,
                            persona: bound.persona ?? null,
                            capabilityScope: bound.capabilityScope,
                            visibility: bound.visibility,
                        },
                        status: {
                            lifecycle,
                            model: modelInfo.model,
                            childModel: modelInfo.childModel,
                            loopId: refLoop?.id ?? null,
                            loopSeq: refLoop?.sequence ?? null,
                            packetCount: refLoop?.packetCount ?? null,
                            waitUntil: activeLoop?.waitUntil ?? null,
                            claimedAt: toEpochMs(refLoop?.claimedAt),
                            terminatedAt: toEpochMs(refLoop?.terminatedAt),
                            descendants: buildSessionDescendants(workspaceSessions, proposals, interactions, bound.sessionId),
                            inbox: projectedInbox,
                            openMessages: projectedOpenMessages,
                            spend,
                        },
                        budget,
                        ...(providerCatalog.aliases !== null ? { providers: providerCatalog.aliases } : {}),
                        history: replayed.history,
                    },
                },
            };
        } catch (err) {
            if (heldBound !== undefined) {
                heldBound.heldUpdates = undefined;
            }
            const reqErr = toRequestError(err);
            if (reqErr.code === -32602 && typeof ctx.params.sessionId === "string" && !peer.sessions.has(ctx.params.sessionId)) {
                peer.closedSessions?.add(ctx.params.sessionId);
            }
            throw reqErr;
        }
    });

    app.onRequest(methods.agent.session.list, async (ctx): Promise<ListSessionsResponse> => {
        peer.client = ctx.client;
        try {
            const origin = httpOrigin();
            const query = parseOverviewRequest(
                ctx.params.cwd,
                ctx.params._meta,
                ctx.params.archived,
                ctx.params.cursor,
            );
            return await listSessionsOverview(seam, opts, origin, query, rt.activeScopes(), {
                ...(actorDirectory !== undefined ? { actorDirectory } : {}),
                rawMeta: ctx.params._meta,
                identity: currentRequestIdentity(),
            });
        } catch (err) {
            throw toRequestError(err);
        }
    });

    app.onRequest(methods.agent.session.archive, async (ctx): Promise<ArchiveSessionResponse> => {
        peer.client = ctx.client;
        try {
            const target = await lookupSessionTarget(
                seam,
                ctx.params.sessionId,
                undefined,
                ctx.params._meta,
                rt.activeScopes(),
            );
            const allSessions = await seam.listSessions(target.workspaceId);
            const subtreeIds = new Set<number>([target.session.id]);
            for (const s of allSessions) {
                if (isDescendantSession(allSessions, s.id, target.session.id)) {
                    subtreeIds.add(s.id);
                }
            }
            const activeSubtreeIds = await findActiveSubtreeSessionIds(target.workspaceId, subtreeIds);
            await cancelSubtreeWork(seam, gates, target.workspaceId, subtreeIds, "Archived by ACP client");
            emitCancelledIdleBeforeUnbind(target.workspaceId, subtreeIds, peers, notifyPeerSession, activeSubtreeIds);
            removeBoundSubtree(gates, target.workspaceId, subtreeIds, peers);
            await seam.setSessionArchived({
                workspaceId: target.workspaceId,
                sessionId: target.session.id,
                archived: true,
            });
            return {};
        } catch (err) {
            throw toRequestError(err);
        }
    });

    app.onRequest(methods.agent.session.unarchive, async (ctx): Promise<UnarchiveSessionResponse> => {
        peer.client = ctx.client;
        try {
            const target = await lookupSessionTarget(
                seam,
                ctx.params.sessionId,
                undefined,
                ctx.params._meta,
                rt.activeScopes(),
            );
            await seam.setSessionArchived({
                workspaceId: target.workspaceId,
                sessionId: target.session.id,
                archived: false,
            });
            return {};
        } catch (err) {
            throw toRequestError(err);
        }
    });

    app.onRequest(methods.agent.session.delete, async (ctx): Promise<DeleteSessionResponse> => {
        peer.client = ctx.client;
        try {
            let target: Awaited<ReturnType<typeof lookupSessionTarget>>;
            try {
                target = await lookupSessionTarget(
                    seam,
                    ctx.params.sessionId,
                    undefined,
                    ctx.params._meta,
                    rt.activeScopes(),
                );
            } catch (lookupErr) {
                if (lookupErr instanceof RequestError && lookupErr.code === -32002) {
                    return {};
                }
                throw lookupErr;
            }
            if (target.session.parentSessionId !== null && target.session.kind === "work") {
                throw RequestError.invalidParams({
                    detail: `Child subagent session '${ctx.params.sessionId}' cannot be deleted directly.`,
                });
            }
            const allSessions = await seam.listSessions(target.workspaceId);
            const subtreeIds = new Set<number>([target.session.id]);
            for (const s of allSessions) {
                if (isDescendantSession(allSessions, s.id, target.session.id)) {
                    subtreeIds.add(s.id);
                }
            }
            const activeSubtreeIds = await findActiveSubtreeSessionIds(target.workspaceId, subtreeIds);
            await cancelSubtreeWork(seam, gates, target.workspaceId, subtreeIds, "Deleted by ACP client");
            emitCancelledIdleBeforeUnbind(target.workspaceId, subtreeIds, peers, notifyPeerSession, activeSubtreeIds);
            const deleted = await seam.deleteSession({
                workspaceId: target.workspaceId,
                sessionId: target.session.id,
            });
            for (const id of deleted.sessionIds) {
                subtreeIds.add(id);
            }
            evictSessionPromptIdempotency(promptIdempotency, target.workspaceId, subtreeIds);
            removeBoundSubtree(gates, target.workspaceId, subtreeIds, peers);
            return {};
        } catch (err) {
            throw toRequestError(err);
        }
    });

    app.onRequest(methods.agent.session.fork, async (ctx): Promise<ForkSessionResponse> => {
        peer.client = ctx.client;
        try {
            assertSinglePortSecurity(ctx.params);
            const rawCursorId: unknown = ctx.params.cursorId;
            if (
                rawCursorId !== undefined &&
                rawCursorId !== null &&
                (typeof rawCursorId !== "string" || rawCursorId.length === 0)
            ) {
                throw new RequestError(-32602, "Fork 'cursorId' must be a non-empty string or null.");
            }
            const activeScopes = rt.activeScopes();
            const plurnkMeta = extractPlurnkMeta(ctx.params._meta);
            const cachedParent = peer.sessions.get(ctx.params.sessionId);
            if (cachedParent !== undefined) {
                assertPeerSessionCeiling(
                    seam,
                    activeScopes,
                    workspaceScopeTarget(cachedParent.workspaceId, cachedParent.workspaceName),
                    cachedParent.capabilityScope,
                    cachedParent.sessionName,
                );
            }
            const parent = cachedParent
                ?? (await resolveSessionBinding(
                    seam,
                    httpOrigin(),
                    peer,
                    ctx.params.sessionId,
                    ctx.params.cwd,
                    false,
                    undefined,
                    opts.historyPageChars,
                    activeScopes,
                    bindingOptions(),
                ));
            const parentRow = await seam.readSession({
                workspaceId: parent.workspaceId,
                identity: { id: parent.sessionId },
            });
            if (parentRow !== null && parentRow.parentSessionId !== null && parentRow.kind === "work") {
                throw RequestError.invalidParams({
                    detail: `Child subagent session '${ctx.params.sessionId}' cannot be forked.`,
                });
            }
            const parentWsTarget = workspaceScopeTarget(parent.workspaceId, parent.workspaceName);
            const { ceiling } = assertPeerSessionCeiling(
                seam,
                activeScopes,
                parentWsTarget,
                parent.capabilityScope,
                parent.sessionName,
            );
            const requestedForkScope = parseRequestedSessionScope(
                plurnkMeta.scopes,
                ceiling,
                parent.workspaceId,
            );
            const hasMcpServers =
                Array.isArray(ctx.params.mcpServers) && ctx.params.mcpServers.length > 0;
            const hasWorkspaceScopedOptions =
                Array.isArray(ctx.params.configOptions) &&
                ctx.params.configOptions.some(
                    (opt) =>
                        isRecord(opt) &&
                        typeof opt.configId === "string" &&
                        isWorkspaceScopedConfigId(opt.configId, seam),
                );
            if (hasMcpServers || hasWorkspaceScopedOptions) {
                assertPeerWorkspaceFullAuthority(seam, activeScopes, parentWsTarget);
            }
            let fromSessionId: number | undefined;
            if (plurnkMeta.fromSession !== undefined) {
                const donorTarget = await lookupSessionTarget(
                    seam,
                    plurnkMeta.fromSession,
                    ctx.params.cwd,
                    { plurnk: { workspaceId: parent.workspaceId } },
                    activeScopes,
                );
                if (donorTarget.workspaceId !== parent.workspaceId) {
                    throw new RequestError(-32602, "Fork donor session must belong to the same workspace.");
                }
                fromSessionId = donorTarget.session.id;
            }
            const forked = await seam.forkSession({
                workspaceId: parent.workspaceId,
                sessionId: parent.sessionId,
                ...(fromSessionId !== undefined ? { fromSessionId } : {}),
                ...(typeof rawCursorId === "string" ? { cursorId: rawCursorId } : {}),
                ...(plurnkMeta.sessionName !== undefined ? { name: plurnkMeta.sessionName } : {}),
                ...(requestedForkScope !== null ? { capabilityScope: requestedForkScope } : {}),
            });
            const forkedSession = await seam.readSession({
                workspaceId: parent.workspaceId,
                identity: { id: forked.sessionId },
            });
            const sessionName = forked.sessionName ?? forkedSession?.name ?? String(forked.sessionId);
            const newSessionId = formatSessionId(parent.workspaceId, sessionName);
            const inheritedOwner =
                parent.control === true &&
                plurnkMeta.control !== false &&
                plurnkMeta.interactive === undefined &&
                plurnkMeta.tools === undefined &&
                typeof seam.readSessionOwner === "function"
                    ? await seam.readSessionOwner({ workspaceId: parent.workspaceId, sessionId: forked.sessionId }).catch(() => null)
                    : null;
            const forkOwnerMeta = {
                ...(parent.control === false && plurnkMeta.control === undefined ? { control: false } : {}),
                ...(inheritedOwner !== null
                    ? { interactive: inheritedOwner.interactive, tools: [...inheritedOwner.tools] }
                    : {}),
                ...(plurnkMeta.control !== undefined ? { control: plurnkMeta.control } : {}),
                ...(plurnkMeta.interactive !== undefined ? { interactive: plurnkMeta.interactive } : {}),
                ...(plurnkMeta.tools !== undefined ? { tools: [...plurnkMeta.tools] } : {}),
            };
            const forkedBound = await resolveSessionBinding(
                seam,
                httpOrigin(),
                peer,
                newSessionId,
                ctx.params.cwd,
                false,
                Object.keys(forkOwnerMeta).length > 0 ? { plurnk: forkOwnerMeta } : undefined,
                opts.historyPageChars,
                activeScopes,
                bindingOptions(),
            );
            peer.closedSessions?.delete(newSessionId);
            peer.suppressInitialOptionUpdates = (peer.suppressInitialOptionUpdates ?? 0) + 1;
            try {
                await applyAcpMcpServers(
                    seam,
                    mcpBridge,
                    ctx.client,
                    parent.workspaceId,
                    ctx.params.mcpServers,
                );
                await applySystemPrompt(
                    seam,
                    parent.workspaceId,
                    forked.sessionId,
                    sessionName,
                    ctx.params.systemPrompt,
                );
                await applyInitialConfigOptions(seam, forkedBound, ctx.params.configOptions);
            } finally {
                peer.suppressInitialOptionUpdates = Math.max(0, (peer.suppressInitialOptionUpdates ?? 1) - 1);
            }
            const configOptions = await buildConfigOptions(seam, parent.workspaceId, forked.sessionId);
            return {
                sessionId: newSessionId,
                configOptions,
                _meta: {
                    plurnk: {
                        sessionId: forked.sessionId,
                        sessionName,
                        capabilityScope: forkedBound.capabilityScope,
                    },
                },
            };
        } catch (err) {
            throw toRequestError(err);
        }
    });

    app.onRequest(methods.agent.session.rewind, async (ctx): Promise<RewindSessionResponse> => {
        peer.client = ctx.client;
        try {
            if (peer.supportsRewind !== true) {
                throw new RequestError(
                    -32602,
                    "Client did not advertise 'capabilities.session.rewind' during initialize.",
                );
            }
            const rawCursorId: unknown = ctx.params.cursorId;
            if (typeof rawCursorId !== "string" || rawCursorId.trim().length === 0) {
                throw new RequestError(-32602, "Rewind 'cursorId' must be a non-empty string.");
            }
            const activeScopes = rt.activeScopes();
            const cachedBound = peer.sessions.get(ctx.params.sessionId);
            if (cachedBound !== undefined) {
                assertPeerSessionCeiling(
                    seam,
                    activeScopes,
                    workspaceScopeTarget(cachedBound.workspaceId, cachedBound.workspaceName),
                    cachedBound.capabilityScope,
                    cachedBound.sessionName,
                );
            }
            const bound =
                cachedBound ??
                (await resolveSessionBinding(
                    seam,
                    httpOrigin(),
                    peer,
                    ctx.params.sessionId,
                    undefined,
                    false,
                    undefined,
                    opts.historyPageChars,
                    activeScopes,
                    bindingOptions(),
                ));
            const verifiedSubject = requestSubject?.() ?? peer.subject ?? null;
            const callerActor =
                typeof verifiedSubject === "string" && verifiedSubject.trim().length > 0
                    ? (parseExteriorActor(verifiedSubject, "acp")?.uri ??
                      `acp://${encodeURIComponent(verifiedSubject.trim())}`)
                    : OWNER_ADDRESS;
            const report = await seam.rewindSession({
                workspaceId: bound.workspaceId,
                sessionId: bound.sessionId,
                actor: callerActor,
                cursorId: rawCursorId,
            });
            for (const p of peers) {
                const notifiedIds = new Set<string>();
                for (const s of p.sessions.values()) {
                    if (s.workspaceId !== bound.workspaceId || s.sessionId !== bound.sessionId) continue;
                    s.translator.rewindToCursor(report.cursorId);
                    if (p.supportsRewind === true && !notifiedIds.has(s.acpSessionId)) {
                        notifiedIds.add(s.acpSessionId);
                        notifyPeerSession(p, s.acpSessionId, {
                            sessionUpdate: "session_rewound",
                            cursorId: report.cursorId,
                        });
                    }
                }
            }
            return {
                _meta: {
                    plurnk: report,
                },
            };
        } catch (err) {
            throw toRequestError(err);
        }
    });

    app.onRequest(methods.agent.session.close, async (ctx): Promise<CloseSessionResponse> => {
        peer.client = ctx.client;
        try {
            const activeScopes = rt.activeScopes();
            const bound = peer.sessions.get(ctx.params.sessionId);
            if (bound !== undefined) {
                const wsTarget = workspaceScopeTarget(bound.workspaceId, bound.workspaceName);
                const peerCaps = evaluatePeerCapabilities(seam, activeScopes);
                const actorOnly = isWorkspaceActorOnlyPrincipal(peerCaps, wsTarget);
                if (!actorOnly) {
                    assertPeerSessionCeiling(seam, activeScopes, wsTarget, bound.capabilityScope, bound.sessionName);
                }
                const row = await seam
                    .readSession({ workspaceId: bound.workspaceId, identity: { id: bound.sessionId } })
                    .catch(() => null);
                if (row !== null && row.parentSessionId !== null && row.kind === "work") {
                    throw RequestError.invalidParams({
                        detail: `Child subagent session '${ctx.params.sessionId}' cannot be closed directly.`,
                    });
                }
                const otherPeersWatching = [...peers].some(
                    (p) =>
                        p !== peer &&
                        [...p.sessions.values()].some(
                            (s) => s.workspaceId === bound.workspaceId && s.sessionId === bound.sessionId,
                        ),
                );
                const subtreeIds = new Set<number>([bound.sessionId]);
                if (!actorOnly && bound.isolatedActorId === undefined && !otherPeersWatching) {
                    const activeSubtreeIds = await findActiveSubtreeSessionIds(bound.workspaceId, subtreeIds);
                    if (bound.foregroundState !== "idle" || activeSubtreeIds.size > 0) {
                        const allSessions = await seam.listSessions(bound.workspaceId).catch(() => []);
                        for (const s of allSessions) {
                            if (isDescendantSession(allSessions, s.id, bound.sessionId)) {
                                subtreeIds.add(s.id);
                            }
                        }
                        await cancelSubtreeWork(seam, gates, bound.workspaceId, subtreeIds, "Closed by ACP client");
                        emitCancelledIdleBeforeUnbind(
                            bound.workspaceId,
                            subtreeIds,
                            [peer],
                            notifyPeerSession,
                            activeSubtreeIds,
                        );
                    }
                }
                const canonicalId = formatSessionId(bound.workspaceId, bound.sessionName);
                removeBoundSubtree(gates, bound.workspaceId, new Set([bound.sessionId]), [peer]);
                if (bound.control === true) {
                    await seam.releaseSessionControl?.({
                        controllerId: peer.controllerId,
                        workspaceId: bound.workspaceId,
                        sessionId: bound.sessionId,
                    });
                }
                peer.closedSessions?.add(ctx.params.sessionId);
                peer.closedSessions?.add(bound.acpSessionId);
                peer.closedSessions?.add(canonicalId);
            } else {
                const lookedUp = await lookupSessionTarget(
                    seam,
                    ctx.params.sessionId,
                    undefined,
                    ctx.params._meta,
                    activeScopes,
                    { allowActorParticipant: true },
                ).catch(() => null);
                if (lookedUp !== null && lookedUp.session.parentSessionId !== null && lookedUp.session.kind === "work") {
                    throw RequestError.invalidParams({
                        detail: `Child subagent session '${ctx.params.sessionId}' cannot be closed directly.`,
                    });
                }
                peer.sessions.delete(ctx.params.sessionId);
                peer.closedSessions?.add(ctx.params.sessionId);
            }
            return {};
        } catch (err) {
            throw toRequestError(err);
        }
    });
};
