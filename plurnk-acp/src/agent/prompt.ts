// {§acp-session-owner} {§acp-action-binding} {§acp-http-authorization}
// `session/prompt` admission, actor authorization, skill/command resolution, and `runLoop` dispatch.

import { fileURLToPath } from "node:url";
import {
    ContentBlock,
    RequestError,
    methods,
    type AgentApp,
    type PromptResponse,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    extractW3cTraceContext,
    hasAnySessionAccess,
    isDefaultExteriorActor,
    isRecord,
    isSessionCapabilitySubset,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    type ApplicationCallerPrincipal,
    type MessageResource,
    type ProblemDetails,
} from "@plurnk/plurnk-contracts";
import { executeSlashCommand } from "../actions.ts";
import { projectInboxItems } from "../log-entry-projection.ts";
import {
    resolvePromptCommand,
    resolveSkillReference,
    type ResolvedPromptCommand,
} from "../session-commands.ts";
import {
    assertPeerSessionCeiling,
    computeEffectiveSessionOwnerPosture,
    evaluatePeerCapabilities,
    extractPlurnkMeta,
    parseRequestedSessionScope,
    resolveAcpOwnerPosture,
    resolveCallerIdentity,
    resolveSessionBinding,
    throwAcpInsufficientScope,
    throwSessionNotFound,
    toRequestError,
    validateApplicationEventSource,
    workspaceScopeTarget,
} from "../sessions.ts";
import {
    joinPromptSegments,
    recordPromptIdempotency,
    resolveMediaAttachmentIdentity,
    uriLeaf,
    type AgentPeerRuntime,
    type PromptSegment,
} from "./context.ts";

export const registerSessionPromptHandler = (app: AgentApp, rt: AgentPeerRuntime): void => {
    const { peer, actionCallbacks } = rt;
    const {
        seam,
        opts,
        actorDirectory,
        peers,
        promptIdempotency,
        httpOrigin,
        requestSubject,
        requestHandle,
        requestName,
        requestPicture,
        requestLocale,
        requestZoneinfo,
        requestCanDelegateActor,
        requestIdentityAssertion,
        requestExpiresAt,
        notifyPeerSession,
        broadcastSessionUpdate,
    } = rt.host;

    app.onRequest(methods.agent.session.prompt, async (ctx): Promise<PromptResponse> => {
        peer.client = ctx.client;
        try {
            const rawIdempotencyKey: unknown = ctx.params.idempotencyKey;
            let idempotencyKey: string | undefined;
            if (rawIdempotencyKey !== undefined && rawIdempotencyKey !== null) {
                if (
                    typeof rawIdempotencyKey !== "string" ||
                    rawIdempotencyKey.length < 1 ||
                    rawIdempotencyKey.length > 255
                ) {
                    throw RequestError.invalidParams({
                        detail: "session/prompt 'idempotencyKey' must be a string of length 1..255.",
                    });
                }
                idempotencyKey = rawIdempotencyKey;
            }
            const plurnkMeta = extractPlurnkMeta(ctx.params._meta);
            const effectiveReply = plurnkMeta.reply ?? true;
            const effectiveWake = plurnkMeta.wake ?? effectiveReply;
            const bindingMeta =
                !effectiveWake && isRecord(ctx.params._meta) && isRecord(ctx.params._meta.plurnk)
                    ? {
                          ...ctx.params._meta,
                          plurnk: {
                              ...ctx.params._meta.plurnk,
                              activate: false,
                          },
                      }
                    : ctx.params._meta;
            const activeScopes = rt.activeScopes();
            const peerCaps = evaluatePeerCapabilities(seam, activeScopes);
            const verifiedSubject = requestSubject?.(peer.subject) ?? peer.subject ?? null;
            const verifiedHandle = requestHandle?.(peer.handle) ?? peer.handle;
            const verifiedName = requestName?.(peer.name) ?? peer.name;
            const verifiedPicture = requestPicture?.(peer.picture) ?? peer.picture;
            const verifiedLocale = requestLocale?.(peer.locale) ?? peer.locale;
            const verifiedZoneinfo = requestZoneinfo?.(peer.zoneinfo) ?? peer.zoneinfo;
            const canDelegateActor = requestCanDelegateActor?.(peer.canDelegateActor) ?? peer.canDelegateActor ?? false;
            const verifiedIdentityAssertion =
                requestIdentityAssertion?.(peer.identityAssertion) ?? peer.identityAssertion;
            const verifiedExpiresAt = requestExpiresAt?.(peer.expiresAt) ?? peer.expiresAt;
            const authActive = seam.credentials?.face() !== null;

            const existingBound = peer.sessions.get(ctx.params.sessionId);
            if (existingBound !== undefined) {
                const existingWsTarget = workspaceScopeTarget(
                    existingBound.workspaceId,
                    existingBound.workspaceName,
                );
                const existingActorOnly = isWorkspaceActorOnlyPrincipal(peerCaps, existingWsTarget);
                if (existingActorOnly) {
                    if (plurnkMeta.scopes !== undefined || plurnkMeta.attenuate === true) {
                        throwAcpInsufficientScope([
                            `acp:${existingBound.workspaceId}`,
                            `session:${existingBound.workspaceId}`,
                        ]);
                    }
                } else {
                    const { ceiling } = assertPeerSessionCeiling(
                        seam,
                        activeScopes,
                        existingWsTarget,
                        existingBound.capabilityScope,
                        existingBound.sessionName,
                    );
                    if (plurnkMeta.scopes !== undefined) {
                        const requested = parseRequestedSessionScope(
                            plurnkMeta.scopes,
                            ceiling,
                            existingBound.workspaceId,
                        );
                        if (!isSessionCapabilitySubset(existingBound.capabilityScope, requested)) {
                            throwAcpInsufficientScope(
                                [`acp:${existingBound.workspaceId}`],
                                `Session '${existingBound.sessionName}' holds capabilities outside the requested _meta.plurnk.scopes.`,
                            );
                        }
                    }
                }
            }
            if (existingBound === undefined && peer.closedSessions?.has(ctx.params.sessionId) === true) {
                throwSessionNotFound(ctx.params.sessionId);
            }
            const allowImplicitCreate =
                hasAnySessionAccess(peerCaps) &&
                (plurnkMeta.workspaceId !== undefined ||
                    plurnkMeta.workspaceName !== undefined ||
                    plurnkMeta.projectRoot !== undefined);
            const bound = existingBound
                ?? (await resolveSessionBinding(
                    seam,
                    httpOrigin(),
                    peer,
                    ctx.params.sessionId,
                    undefined,
                    allowImplicitCreate,
                    bindingMeta,
                    opts.historyPageChars,
                    activeScopes,
                    {
                        ...(actorDirectory !== undefined ? { actorDirectory } : {}),
                        peers,
                        requestIdentity: {
                            subject: verifiedSubject,
                            handle: verifiedHandle,
                            name: verifiedName,
                            picture: verifiedPicture,
                            locale: verifiedLocale,
                            zoneinfo: verifiedZoneinfo,
                            canDelegateActor,
                        },
                    },
                ));
            const wsTarget = workspaceScopeTarget(bound.workspaceId, bound.workspaceName);
            const actorOnly = isWorkspaceActorOnlyPrincipal(peerCaps, wsTarget);
            if (actorOnly && plurnkMeta.proposalPolicy !== undefined) {
                throwAcpInsufficientScope([`acp:${bound.workspaceId}`, `session:${bound.workspaceId}`]);
            }
            const canDispatchApplicationEvents =
                !actorOnly && (bound.isolatedActorId === undefined || canDelegateActor);
            if (
                !canDispatchApplicationEvents &&
                (plurnkMeta.kind === "event" || plurnkMeta.rawEventSource !== undefined)
            ) {
                throwAcpInsufficientScope(
                    [`acp:${bound.workspaceId}`, `session:${bound.workspaceId}`],
                    "Actor participant tokens cannot dispatch application event turns.",
                );
            }
            let eventSource: string | undefined;
            if (plurnkMeta.rawEventSource !== undefined) {
                if (plurnkMeta.kind !== "event") {
                    const problem = Problems.create(
                        "acp",
                        "event-source-invalid",
                        400,
                        "_meta.plurnk.source requires _meta.plurnk.kind: 'event'.",
                    );
                    throw new RequestError(-32602, `${problem.detail} (event-source-invalid)`, { ...problem, problem });
                }
                eventSource = validateApplicationEventSource(plurnkMeta.rawEventSource);
            }
            if (
                !actorOnly &&
                existingBound !== undefined &&
                plurnkMeta.control !== false &&
                (plurnkMeta.interactive !== undefined ||
                    plurnkMeta.tools !== undefined ||
                    existingBound.control !== true)
            ) {
                const priorFallback =
                    existingBound.control === true &&
                    existingBound.ownerInteractive !== undefined &&
                    existingBound.ownerTools !== undefined
                        ? {
                              interactive: existingBound.ownerInteractive,
                              tools: existingBound.ownerTools,
                          }
                        : undefined;
                const peerPosture = resolveAcpOwnerPosture(plurnkMeta, priorFallback);
                existingBound.control = true;
                existingBound.ownerInteractive = peerPosture.interactive;
                existingBound.ownerTools = peerPosture.tools;
                const effectivePosture = computeEffectiveSessionOwnerPosture(
                    peerPosture,
                    peer,
                    bound.workspaceId,
                    bound.sessionId,
                    peers,
                );
                await seam.registerSessionOwner(bound.workspaceId, {
                    address: effectivePosture.address,
                    tools: [...effectivePosture.tools],
                    interactive: effectivePosture.interactive,
                });
                await seam.claimSessionOwner({
                    workspaceId: bound.workspaceId,
                    sessionId: bound.sessionId,
                    owner: effectivePosture.address,
                });
            }
            const callerIdentity = resolveCallerIdentity(
                seam,
                {
                    subject: verifiedSubject,
                    handle: verifiedHandle,
                    name: verifiedName,
                    picture: verifiedPicture,
                    locale: verifiedLocale,
                    zoneinfo: verifiedZoneinfo,
                    canDelegateActor,
                    scopes: activeScopes,
                    wsTarget,
                },
                plurnkMeta.actor,
            );
            const { principalId, actorProfile, isDelegatedExteriorActor } = callerIdentity;
            if (actorDirectory !== undefined) {
                await actorDirectory.assertActorRosterAdmitted({
                    workspaceId: bound.workspaceId,
                    actorId: principalId,
                    isFullWorkspaceAuthority: isWorkspaceFullAuthority(peerCaps, wsTarget),
                    isDelegatedExteriorActor,
                });
                if (callerIdentity.claims !== undefined) {
                    await actorDirectory.autoUpsertActorClaims(bound.workspaceId, callerIdentity.claims);
                }
            }
            const displayActor = actorProfile?.handle ?? principalId;
            const forbidOperatorCommands =
                (plurnkMeta.actor !== undefined && !isDefaultExteriorActor(principalId)) ||
                actorOnly ||
                bound.isolatedActorId !== undefined;

            const promptSegments: PromptSegment[] = [];
            const promptOpenPaths: string[] = [];
            const attachments: MessageResource[] = [];
            let pendingBuiltinCommand: Extract<ResolvedPromptCommand, { readonly kind: "builtin" }> | null = null;
            for (const block of ctx.params.prompt as readonly ContentBlock[]) {
                const rawBlock: unknown = block;
                if (!isRecord(rawBlock) || typeof rawBlock.type !== "string") {
                    throw RequestError.invalidParams({
                        detail: "Prompt content block must be an object with a string 'type'.",
                    });
                }
                if (block.type === "text") {
                    if (typeof block.text !== "string") {
                        throw RequestError.invalidParams({
                            detail: "Prompt 'text' content block requires a string 'text'.",
                        });
                    }
                    if (block.text.length > 0) {
                        promptSegments.push({ kind: "text", value: block.text });
                    }
                } else if (ContentBlock.isSkill(block)) {
                    const skillRef = await resolveSkillReference(seam, bound.workspaceId, block.name, bound.sessionId);
                    if (skillRef === null) {
                        throw RequestError.invalidParams({
                            detail: `Unknown or unavailable skill '${block.name}'.`,
                        });
                    }
                    promptOpenPaths.push(skillRef.target);
                    promptSegments.push({ kind: "skill", value: `$${skillRef.alias}` });
                } else if (
                    isRecord(rawBlock) &&
                    rawBlock.type === "command" &&
                    typeof rawBlock.name === "string"
                ) {
                    const cmdName = rawBlock.name;
                    const cmdInput = rawBlock.input;
                    const resolved = await resolvePromptCommand(
                        seam,
                        bound.workspaceId,
                        cmdName,
                        cmdInput,
                        bound.projectRoot,
                        bound.sessionId,
                    );
                    if (forbidOperatorCommands && (resolved?.kind === "builtin" || resolved?.kind === "learn")) {
                        const problem = Problems.create(
                            "acp",
                            "actor-not-authorized",
                            403,
                            `Actor '${principalId}' is not authorized to invoke operator command '/${cmdName}'.`,
                        );
                        throw new RequestError(-32000, problem.detail, {
                            ...problem,
                            problem,
                        });
                    }
                    if (resolved?.kind === "learn") {
                        if (!resolved.expansion.ok) {
                            throw RequestError.invalidParams({ detail: resolved.expansion.error });
                        }
                        promptSegments.push({ kind: "text", value: resolved.expansion.prompt });
                    } else if (resolved?.kind === "builtin") {
                        if (ctx.params.prompt.length === 1) {
                            pendingBuiltinCommand = resolved;
                        }
                        const suffix = resolved.rest.length > 0 ? ` ${resolved.rest}` : "";
                        promptSegments.push({ kind: "text", value: `/${resolved.cmd}${suffix}` });
                    } else if (resolved?.kind === "open_path") {
                        promptOpenPaths.push(resolved.target);
                        if (resolved.text.length > 0) {
                            promptSegments.push({ kind: "text", value: resolved.text });
                        }
                    } else {
                        const rawInputStr =
                            typeof cmdInput === "string"
                                ? cmdInput.trim()
                                : isRecord(cmdInput) && typeof cmdInput.text === "string"
                                  ? cmdInput.text.trim()
                                  : "";
                        promptSegments.push({
                            kind: "text",
                            value: rawInputStr.length > 0 ? `/${cmdName} ${rawInputStr}` : `/${cmdName}`,
                        });
                    }
                } else if (block.type === "resource_link" && typeof block.uri === "string" && block.uri.length > 0) {
                    let targetPath = block.uri;
                    if (block.uri.startsWith("file://")) {
                        try {
                            targetPath = fileURLToPath(block.uri);
                        } catch {
                            targetPath = block.uri;
                        }
                    }
                    promptOpenPaths.push(targetPath);
                } else if (block.type === "resource" && isRecord(block.resource)) {
                    const res = block.resource;
                    const uri = typeof res.uri === "string" && res.uri.length > 0 ? res.uri : "resource";
                    const name = uriLeaf(uri) ?? "resource";
                    const mediaType =
                        typeof res.mimeType === "string" && res.mimeType.length > 0
                            ? res.mimeType
                            : "text" in res
                              ? "text/plain"
                              : "application/octet-stream";
                    if ("text" in res && typeof res.text === "string") {
                        attachments.push({
                            name,
                            mediaType,
                            bytes: new TextEncoder().encode(res.text),
                            target: uri,
                        });
                    } else if ("blob" in res && typeof res.blob === "string") {
                        attachments.push({
                            name,
                            mediaType,
                            bytes: new Uint8Array(Buffer.from(res.blob, "base64")),
                            target: uri,
                        });
                    }
                } else if (
                    (block.type === "image" || block.type === "audio") &&
                    typeof block.data === "string" &&
                    typeof block.mimeType === "string"
                ) {
                    const { name, target } = resolveMediaAttachmentIdentity(rawBlock, block.type, block.mimeType);
                    attachments.push({
                        name,
                        mediaType: block.mimeType,
                        bytes: new Uint8Array(Buffer.from(block.data, "base64")),
                        ...(target !== undefined ? { target } : {}),
                    });
                } else {
                    throw RequestError.invalidParams({
                        detail: `Unsupported prompt content block type '${rawBlock.type}'.`,
                    });
                }
            }
            if (
                !forbidOperatorCommands &&
                pendingBuiltinCommand === null &&
                promptSegments.length === 1 &&
                promptSegments[0].kind === "text" &&
                promptSegments[0].value.trim().startsWith("/")
            ) {
                const trimmedPart = promptSegments[0].value.trim();
                const spaceIdx = trimmedPart.indexOf(" ");
                const rawCmd = spaceIdx === -1 ? trimmedPart.slice(1) : trimmedPart.slice(1, spaceIdx);
                const rest = spaceIdx === -1 ? "" : trimmedPart.slice(spaceIdx + 1).trim();
                const resolved = await resolvePromptCommand(
                    seam,
                    bound.workspaceId,
                    rawCmd,
                    rest,
                    bound.projectRoot,
                    bound.sessionId,
                );
                if (resolved?.kind === "learn") {
                    if (!resolved.expansion.ok) {
                        throw RequestError.invalidParams({ detail: resolved.expansion.error });
                    }
                    promptSegments.splice(0, promptSegments.length, { kind: "text" as const, value: resolved.expansion.prompt });
                } else if (resolved?.kind === "builtin") {
                    pendingBuiltinCommand = resolved;
                } else if (resolved?.kind === "open_path") {
                    promptOpenPaths.push(resolved.target);
                    promptSegments.splice(
                        0,
                        promptSegments.length,
                        ...(resolved.text.length > 0 ? [{ kind: "text" as const, value: resolved.text }] : []),
                    );
                }
            }
            const mergedOpenPaths = [...(plurnkMeta.openPaths ?? []), ...promptOpenPaths];
            const rawText = joinPromptSegments(promptSegments);
            if (rawText.trim().length === 0 && attachments.length === 0 && mergedOpenPaths.length === 0) {
                const problem = Problems.create("acp", "user-message-text-required", 400, "Prompt must contain non-empty text.");
                throw new RequestError(-32602, problem.detail, { ...problem, problem });
            }
            const text =
                rawText.trim().length > 0
                    ? rawText
                    : mergedOpenPaths.length > 0
                      ? mergedOpenPaths.map((p) => `<${p}>`).join("\n")
                      : "";
            const messageId = plurnkMeta.messageId ?? crypto.randomUUID();
            const messageAddress = `acp://${encodeURIComponent(principalId)}/sessions/${encodeURIComponent(bound.acpSessionId)}/messages/${encodeURIComponent(messageId)}`;
            const admissionBody = text.length > 0 ? text : attachments.map((a) => `<${a.name}>`).join("\n");

            const executePrompt = async (): Promise<PromptResponse> => {
                await seam.messageAdmission({
                    workspaceId: bound.workspaceId,
                    address: messageAddress,
                    body: admissionBody,
                });

                if (pendingBuiltinCommand !== null) {
                    broadcastSessionUpdate(bound.workspaceId, bound.sessionId, (s) => [
                        {
                            sessionId: s.acpSessionId,
                            update: { sessionUpdate: "state_update", state: "running" },
                        },
                    ]);
                    const replyText = await executeSlashCommand(
                        seam,
                        httpOrigin(),
                        bound,
                        pendingBuiltinCommand.cmd,
                        pendingBuiltinCommand.rest,
                        peer,
                        notifyPeerSession,
                        actionCallbacks,
                        verifiedSubject,
                        verifiedHandle,
                        verifiedName,
                        activeScopes,
                    );
                    broadcastSessionUpdate(bound.workspaceId, bound.sessionId, (s) => [
                        {
                            sessionId: s.acpSessionId,
                            update: {
                                sessionUpdate: "agent_message_chunk",
                                messageId,
                                content: { type: "text", text: replyText },
                            },
                        },
                        {
                            sessionId: s.acpSessionId,
                            update: {
                                sessionUpdate: "state_update",
                                state: "idle",
                                stopReason: "end_turn",
                            },
                        },
                    ]);
                    return { messageId };
                }

                notifyPeerSession(peer, bound.acpSessionId, {
                    sessionUpdate: "_plurnk_telemetry",
                    _meta: {
                        plurnk: {
                            workspace: {
                                id: bound.workspaceId,
                                name: bound.workspaceName,
                                projectRoot: bound.projectRoot,
                                projectLabel: bound.projectLabel,
                                preparation: seam.workspacePreparationStatus(bound.workspaceId),
                                activity: seam.workspaceDerivationStatus(bound.workspaceId),
                            },
                        },
                    },
                });
                if (effectiveWake) {
                    broadcastSessionUpdate(bound.workspaceId, bound.sessionId, (s) => [
                        {
                            sessionId: s.acpSessionId,
                            update: {
                                sessionUpdate: "state_update",
                                state: "running",
                                _meta: {
                                    plurnk: {
                                        actor: displayActor,
                                        ...(actorProfile !== undefined ? { actorProfile } : {}),
                                    },
                                },
                            },
                        },
                    ]);
                }

                const maxTurns = plurnkMeta.maxTurns ?? opts.maxTurns;
                const broadcastPromptRefusal = (problem: ProblemDetails): void => {
                    if (!effectiveWake) return;
                    broadcastSessionUpdate(bound.workspaceId, bound.sessionId, (s) => [
                        {
                            sessionId: s.acpSessionId,
                            update: {
                                sessionUpdate: "state_update",
                                state: "idle",
                                stopReason: "refusal",
                                _meta: {
                                    plurnk: {
                                        actor: displayActor,
                                        ...(actorProfile !== undefined ? { actorProfile } : {}),
                                        terminal: {
                                            status: problem.status ?? 500,
                                            turnCount: 0,
                                            elapsedMs: 0,
                                            reason: "refusal",
                                            problem,
                                        },
                                    },
                                },
                            },
                        },
                    ]);
                };
                const rawMetaRecord = isRecord(ctx.params._meta) ? ctx.params._meta : undefined;
                const rawPlurnkMetaRecord =
                    rawMetaRecord !== undefined && isRecord(rawMetaRecord.plurnk)
                        ? rawMetaRecord.plurnk
                        : undefined;
                const traceContext = extractW3cTraceContext(
                    rawMetaRecord,
                    rawPlurnkMetaRecord,
                    rt.activeTraceContext?.(),
                );
                let metaIdToken: string | undefined;
                let metaIdTokenSub: string | undefined;
                let metaIdTokenExpMs: number | undefined;
                if (typeof rawPlurnkMetaRecord?.idToken === "string" && rawPlurnkMetaRecord.idToken.trim().length > 0) {
                    const candidateToken = rawPlurnkMetaRecord.idToken.trim();
                    const parts = candidateToken.split(".");
                    if (parts.length === 3 && parts[1] !== undefined) {
                        try {
                            const claimsPayload: unknown = JSON.parse(
                                Buffer.from(parts[1], "base64url").toString("utf8"),
                            );
                            if (isRecord(claimsPayload)) {
                                if (typeof claimsPayload.sub === "string" && claimsPayload.sub.trim().length > 0) {
                                    metaIdTokenSub = claimsPayload.sub.trim();
                                }
                                if (typeof claimsPayload.exp === "number" && Number.isFinite(claimsPayload.exp)) {
                                    metaIdTokenExpMs = claimsPayload.exp * 1000;
                                }
                            }
                        } catch {
                            // Non-JSON payload rejected below when authActive requires subject match.
                        }
                    }
                    if (authActive) {
                        if (verifiedSubject === null || metaIdTokenSub !== verifiedSubject) {
                            const problem = Problems.create(
                                "acp",
                                "actor-not-authorized",
                                403,
                                "Supplied _meta.plurnk.idToken subject does not match the authenticated bearer subject.",
                            );
                            throw new RequestError(-32000, problem.detail, { ...problem, problem });
                        }
                    }
                    metaIdToken = candidateToken;
                }
                const effectivePrincipalSubject =
                    verifiedSubject !== null && verifiedSubject.trim().length > 0
                        ? verifiedSubject.trim()
                        : !authActive && metaIdToken !== undefined
                          ? (metaIdTokenSub ?? "operator")
                          : undefined;
                const effectiveIdToken = metaIdToken ?? verifiedIdentityAssertion;
                const effectiveExpiresAt = metaIdTokenExpMs ?? verifiedExpiresAt;
                const callerPrincipal: ApplicationCallerPrincipal | undefined =
                    effectivePrincipalSubject !== undefined
                        ? {
                              subject: effectivePrincipalSubject,
                              ...(effectiveIdToken !== undefined ? { idToken: effectiveIdToken } : {}),
                              ...(effectiveExpiresAt !== undefined ? { expiresAt: effectiveExpiresAt } : {}),
                          }
                        : undefined;
                let ack: Awaited<ReturnType<typeof seam.runLoop>>;
                try {
                    ack = await seam.runLoop({
                        workspaceId: bound.workspaceId,
                        sessionId: bound.sessionId,
                        prompt: text,
                        ...(plurnkMeta.kind !== undefined ? { kind: plurnkMeta.kind } : {}),
                        source:
                            plurnkMeta.kind === "event" && eventSource !== undefined
                                ? eventSource
                                : messageAddress,
                        messageAddress,
                        ...(actorProfile !== undefined ? { actor: actorProfile } : {}),
                        ...(attachments.length > 0 ? { attachments } : {}),
                        ...(maxTurns !== undefined ? { maxTurns } : {}),
                        ...(plurnkMeta.proposalPolicy !== undefined ? { proposalPolicy: plurnkMeta.proposalPolicy } : {}),
                        ...(mergedOpenPaths.length > 0 ? { openPaths: mergedOpenPaths } : {}),
                        ...(plurnkMeta.envelope !== undefined ? { envelope: plurnkMeta.envelope } : {}),
                        ...(plurnkMeta.reply !== undefined ? { reply: plurnkMeta.reply } : {}),
                        ...(plurnkMeta.wake !== undefined ? { wake: plurnkMeta.wake } : {}),
                        ...(plurnkMeta.outputSchema !== undefined ? { outputSchema: plurnkMeta.outputSchema } : {}),
                        ...(traceContext !== undefined ? { traceContext } : {}),
                        ...(callerPrincipal !== undefined ? { principal: callerPrincipal } : {}),
                    });
                } catch (runErr) {
                    const reqErr = toRequestError(runErr);
                    const problemData =
                        Problems.fromError(runErr) ??
                        Problems.create("module:acp", "prompt-failed", 500, reqErr.message);
                    broadcastPromptRefusal(problemData);
                    throw reqErr;
                }

                if (ack.problem !== undefined) {
                    broadcastPromptRefusal(ack.problem);
                    throw new RequestError(-32000, ack.problem.detail, ack.problem);
                }

                const [rawInbox, rawOpenMessages] = await Promise.all([
                    seam.readInbox({ workspaceId: bound.workspaceId, sessionId: bound.sessionId }),
                    seam.readOpenMessages({ workspaceId: bound.workspaceId, sessionId: bound.sessionId }),
                ]);
                const origin = httpOrigin();
                const mappedInbox = projectInboxItems(rawInbox, bound.acpSessionId, origin, bound.workspaceId, bound.sessionId);
                const mappedOpenMessages = projectInboxItems(rawOpenMessages, bound.acpSessionId, origin, bound.workspaceId, bound.sessionId);
                if (
                    mappedInbox.some((item) => item.id === messageId) ||
                    mappedOpenMessages.some((item) => item.id === messageId)
                ) {
                    broadcastSessionUpdate(bound.workspaceId, bound.sessionId, (s) => [
                        {
                            sessionId: s.acpSessionId,
                            update: {
                                sessionUpdate: "_plurnk_telemetry",
                                _meta: {
                                    plurnk: {
                                        status: {
                                            inbox: mappedInbox,
                                            openMessages: mappedOpenMessages,
                                        },
                                    },
                                },
                            },
                        },
                    ]);
                }

                return {
                    messageId,
                    _meta: {
                        plurnk: {
                            workspaceId: bound.workspaceId,
                            sessionId: bound.sessionId,
                            loopId: ack.loopId,
                            action: ack.action,
                            ...(typeof ack.resource === "string" ? { resource: ack.resource } : {}),
                            ...(plurnkMeta.kind !== undefined ? { kind: plurnkMeta.kind } : {}),
                            ...(eventSource !== undefined ? { source: eventSource } : {}),
                            ...(actorProfile !== undefined ? { actor: actorProfile.handle, actorProfile } : {}),
                            workspace: {
                                id: bound.workspaceId,
                                name: bound.workspaceName,
                            },
                        },
                    },
                };
            };

            if (idempotencyKey !== undefined) {
                const idemStoreKey = `${bound.workspaceId}:${bound.sessionId}:${idempotencyKey}`;
                const promptHash = JSON.stringify(ctx.params.prompt);
                const existing = promptIdempotency.get(idemStoreKey);
                if (existing !== undefined) {
                    if (existing.promptHash !== promptHash) {
                        throw RequestError.invalidParams({
                            detail: `idempotencyKey '${idempotencyKey}' was already used for a different prompt in this session.`,
                        });
                    }
                    return await existing.promise;
                }
                const inFlightPromise = executePrompt();
                const entry = { promptHash, promise: inFlightPromise };
                recordPromptIdempotency(promptIdempotency, idemStoreKey, entry);
                void inFlightPromise.catch(() => {
                    if (promptIdempotency.get(idemStoreKey) === entry) {
                        promptIdempotency.delete(idemStoreKey);
                    }
                });
                return await inFlightPromise;
            }

            return await executePrompt();
        } catch (err) {
            throw toRequestError(err);
        }
    });
};
