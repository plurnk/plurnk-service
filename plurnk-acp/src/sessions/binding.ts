// {§acp-daemon-client} {§acp-session-owner} {§acp-actor-isolation} Session binding, owner posture, and control-lease acquisition.

import { RequestError } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    deriveWorkspaceSessionCapabilityScope,
    hasWorkspaceParticipantAccess,
    intersectSessionCapabilityScopes,
    isSessionCapabilitySubset,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    type ApplicationSessionProjection,
    type SessionVisibility,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { ActorDirectory } from "../actors.ts";
import SessionTranslator from "../SessionTranslator.ts";
import {
    OWNER_ADDRESS,
    extractPlurnkMeta,
    extractProblemFromError,
    formatSessionId,
    parseSessionId,
    type AcpPeer,
    type BoundSession,
} from "./metadata.ts";
import {
    computeIsolatedActorId,
    evaluatePeerCapabilities,
    parseRequestedSessionScope,
    resolveCallerIdentity,
    resolveWorkspace,
    throwAcpInsufficientScope,
    throwSessionNotFound,
    workspaceScopeTarget,
} from "./authorization.ts";

export interface AcpOwnerPosture {
    readonly interactive: boolean;
    readonly tools: readonly string[];
}

const ACP_INTERACTIVE_OWNER_TOOLS = ["request_approval", "question", "mcp_input_required"] as const;

export const resolveAcpOwnerPosture = (
    plurnkMeta: { readonly interactive?: boolean; readonly tools?: readonly string[] },
): AcpOwnerPosture => {
    const interactive = plurnkMeta.interactive ?? true;
    const clientTools =
        plurnkMeta.tools ??
        (interactive ? ["question", "mcp_input_required"] : []);
    const tools = interactive
        ? ["request_approval", ...new Set(clientTools.filter((t) => t !== "request_approval"))]
        : [...new Set(clientTools)];
    return {
        interactive,
        tools,
    };
};

export const resolveSessionBinding = async (
    seam: ApplicationPort,
    origin: string,
    peer: AcpPeer,
    rawSessionId: string | undefined,
    cwd: string | undefined,
    createIfMissing: boolean,
    meta?: unknown,
    historyPageChars?: number,
    activeScopes?: readonly string[],
    bindingOptions?: {
        readonly actorDirectory?: ActorDirectory;
        readonly peers?: Iterable<AcpPeer>;
        readonly requestIdentity?: {
            readonly subject?: string | null;
            readonly handle?: string;
            readonly name?: string;
            readonly picture?: string;
            readonly locale?: string;
            readonly zoneinfo?: string;
            readonly canDelegateActor?: boolean;
        };
    },
): Promise<BoundSession> => {
    const plurnkMeta = extractPlurnkMeta(meta);
    const allowCreate = plurnkMeta.create ?? createIfMissing;
    const effectiveScopes = activeScopes ?? peer.scopes;
    const peerCapabilities = evaluatePeerCapabilities(seam, effectiveScopes);
    const hasGlobalCreate = peerCapabilities.acp || peerCapabilities.fullAuthority;
    const allowCreateWorkspace = allowCreate && hasGlobalCreate;
    const resolveScopedWorkspace = async (): Promise<{
        readonly workspaceId: number;
        readonly workspaceName: string;
        readonly projectRoot: string | null;
        readonly projectLabel: string | null;
    }> => {
        try {
            return await resolveWorkspace(
                seam,
                cwd,
                plurnkMeta.workspaceId,
                plurnkMeta.workspaceName,
                allowCreateWorkspace,
                plurnkMeta.projectRoot,
                plurnkMeta.config,
            );
        } catch (err) {
            const problem = extractProblemFromError(err);
            if (problem !== null && problem.status === 404 && !hasGlobalCreate) {
                if (
                    cwd === undefined &&
                    plurnkMeta.workspaceId === undefined &&
                    plurnkMeta.workspaceName === undefined &&
                    plurnkMeta.projectRoot === undefined
                ) {
                    const granted = await seam.listWorkspaces({ archived: false, scopes: effectiveScopes });
                    const matching = granted.find((ws) => {
                        const target = workspaceScopeTarget(ws.id, ws.name);
                        return allowCreate
                            ? deriveWorkspaceSessionCapabilityScope(peerCapabilities, target).allowed
                            : hasWorkspaceParticipantAccess(peerCapabilities, target);
                    });
                    if (matching !== undefined) {
                        return {
                            workspaceId: matching.id,
                            workspaceName: matching.name,
                            projectRoot: matching.projectRoot ?? null,
                            projectLabel: matching.projectLabel ?? null,
                        };
                    }
                }
                if (allowCreate) {
                    return throwAcpInsufficientScope(["acp"]);
                }
            }
            throw err;
        }
    };

    let workspaceId: number;
    let workspaceName: string;
    let projectRoot: string | null = null;
    let projectLabel: string | null = null;
    let requestedSessionName: string | undefined;

    if (rawSessionId !== undefined && rawSessionId.includes("#")) {
        const parsed = parseSessionId(rawSessionId);
        if (parsed === null) {
            throw new RequestError(
                -32602,
                `Invalid session address '${rawSessionId}'. (session-address-invalid)`,
                Problems.create("acp", "session-address-invalid", 400, `Invalid session address '${rawSessionId}'.`),
            );
        }
        try {
            const attached = await seam.attachWorkspace(
                parsed.workspaceId !== undefined
                    ? { workspaceId: parsed.workspaceId }
                    : { name: parsed.workspaceName! },
            );
            workspaceId = attached.workspaceId;
            workspaceName = attached.workspaceName;
            projectRoot = attached.projectRoot ?? null;
            projectLabel = attached.projectLabel ?? null;
        } catch (err) {
            const problem = extractProblemFromError(err);
            if (problem !== null && problem.status === 404) {
                return throwSessionNotFound(rawSessionId);
            }
            throw err;
        }
        requestedSessionName = parsed.sessionName;
    } else if (rawSessionId !== undefined && rawSessionId.length > 0) {
        const lookupNamespace = plurnkMeta.reference?.namespace ?? "acp";
        const ref = await seam.readSessionReference({ namespace: lookupNamespace, reference: rawSessionId });
        if (ref !== null) {
            const attached = await seam.attachWorkspace({ workspaceId: ref.workspaceId });
            const session = await seam.readSession({
                workspaceId: ref.workspaceId,
                identity: { id: ref.sessionId },
            });
            if (session === null) {
                return throwSessionNotFound(rawSessionId);
            }
            workspaceId = attached.workspaceId;
            workspaceName = attached.workspaceName;
            projectRoot = attached.projectRoot ?? null;
            projectLabel = attached.projectLabel ?? null;
            requestedSessionName = session.name;
        } else {
            try {
                const resolved = await resolveScopedWorkspace();
                workspaceId = resolved.workspaceId;
                workspaceName = resolved.workspaceName;
                projectRoot = resolved.projectRoot;
                projectLabel = resolved.projectLabel;
            } catch (err) {
                const problem = extractProblemFromError(err);
                if (!allowCreate && problem !== null && problem.status === 404) {
                    return throwSessionNotFound(rawSessionId);
                }
                throw err;
            }
            requestedSessionName = rawSessionId;
        }
    } else if (plurnkMeta.reference !== undefined) {
        const existingRef = await seam.readSessionReference(plurnkMeta.reference);
        const hasExplicitWorkspaceConflict =
            existingRef !== null &&
            plurnkMeta.workspaceId !== undefined &&
            plurnkMeta.workspaceId !== existingRef.workspaceId;
        if (existingRef !== null && !hasExplicitWorkspaceConflict) {
            const attached = await seam.attachWorkspace({ workspaceId: existingRef.workspaceId });
            const existingSession = await seam.readSession({
                workspaceId: existingRef.workspaceId,
                identity: { id: existingRef.sessionId },
            });
            if (existingSession === null) {
                return throwSessionNotFound(plurnkMeta.reference.reference);
            }
            if (plurnkMeta.sessionName !== undefined && plurnkMeta.sessionName !== existingSession.name) {
                workspaceId = attached.workspaceId;
                workspaceName = attached.workspaceName;
                projectRoot = attached.projectRoot ?? null;
                projectLabel = attached.projectLabel ?? null;
                requestedSessionName = plurnkMeta.sessionName;
            } else {
                workspaceId = attached.workspaceId;
                workspaceName = attached.workspaceName;
                projectRoot = attached.projectRoot ?? null;
                projectLabel = attached.projectLabel ?? null;
                requestedSessionName = existingSession.name;
            }
        } else {
            const resolved = await resolveScopedWorkspace();
            workspaceId = resolved.workspaceId;
            workspaceName = resolved.workspaceName;
            projectRoot = resolved.projectRoot;
            projectLabel = resolved.projectLabel;
            requestedSessionName = plurnkMeta.sessionName;
        }
    } else {
        const resolved = await resolveScopedWorkspace();
        workspaceId = resolved.workspaceId;
        workspaceName = resolved.workspaceName;
        projectRoot = resolved.projectRoot;
        projectLabel = resolved.projectLabel;
        requestedSessionName = plurnkMeta.sessionName;
    }

    const wsTarget = workspaceScopeTarget(workspaceId, workspaceName);
    const actorOnly = isWorkspaceActorOnlyPrincipal(peerCapabilities, wsTarget);
    const callerIdentity = resolveCallerIdentity(
        seam,
        {
            subject:
                bindingOptions?.requestIdentity?.subject !== undefined
                    ? bindingOptions.requestIdentity.subject
                    : peer.subject,
            handle: bindingOptions?.requestIdentity?.handle ?? peer.handle,
            name: bindingOptions?.requestIdentity?.name ?? peer.name,
            picture: bindingOptions?.requestIdentity?.picture ?? peer.picture,
            locale: bindingOptions?.requestIdentity?.locale ?? peer.locale,
            zoneinfo: bindingOptions?.requestIdentity?.zoneinfo ?? peer.zoneinfo,
            canDelegateActor:
                bindingOptions?.requestIdentity?.canDelegateActor ?? peer.canDelegateActor,
            scopes: effectiveScopes,
            wsTarget,
        },
        plurnkMeta.actor,
    );

    if (bindingOptions?.actorDirectory !== undefined) {
        await bindingOptions.actorDirectory.assertActorRosterAdmitted({
            workspaceId,
            actorId: callerIdentity.principalId,
            isFullWorkspaceAuthority: isWorkspaceFullAuthority(peerCapabilities, wsTarget),
            isDelegatedExteriorActor: callerIdentity.isDelegatedExteriorActor,
        });
    }

    let peerControl = false;
    let session: ApplicationSessionProjection | null;
    if (actorOnly) {
        if (allowCreate || plurnkMeta.create === true) {
            return throwAcpInsufficientScope(
                [`acp:${workspaceId}`, `session:${workspaceId}`],
                "Actor participant tokens cannot create sessions.",
            );
        }
        if (
            plurnkMeta.scopes !== undefined ||
            plurnkMeta.attenuate === true ||
            plurnkMeta.persona !== undefined ||
            plurnkMeta.visibility !== undefined
        ) {
            return throwAcpInsufficientScope(
                [`acp:${workspaceId}`, `session:${workspaceId}`],
                "Actor participant tokens cannot modify session capability scopes, persona, or visibility.",
            );
        }
        session =
            requestedSessionName !== undefined
                ? await seam.readSession({ workspaceId, identity: { name: requestedSessionName } })
                : null;
        if (session === null) {
            const label = rawSessionId ?? requestedSessionName ?? "unknown";
            return throwSessionNotFound(label);
        }
        if (bindingOptions?.actorDirectory !== undefined && callerIdentity.claims !== undefined) {
            await bindingOptions.actorDirectory.autoUpsertActorClaims(workspaceId, callerIdentity.claims);
        }
    } else {
        const derived = deriveWorkspaceSessionCapabilityScope(peerCapabilities, wsTarget);
        if (!derived.allowed) {
            return throwAcpInsufficientScope([`acp:${workspaceId}`, `session:${workspaceId}`]);
        }
        const requestedScope = parseRequestedSessionScope(plurnkMeta.scopes, derived.scope, workspaceId);

        const takeControl = plurnkMeta.control !== false;
        session =
            requestedSessionName !== undefined
                ? await seam.readSession({ workspaceId, identity: { name: requestedSessionName } })
                : null;

        const existingPeerSession =
            session !== null
                ? [...peer.sessions.values()].find(
                      (s) => s.workspaceId === workspaceId && s.sessionId === session!.id,
                  )
                : undefined;
        const explicitPosture = plurnkMeta.interactive !== undefined || plurnkMeta.tools !== undefined;
        const peerPosture = resolveAcpOwnerPosture(plurnkMeta);
        if (takeControl) {
            peerControl = true;
            if (plurnkMeta.activate === true) {
                await seam.activateWorkspace({ workspaceId });
            }
            await seam.registerSessionOwner(workspaceId, {
                address: OWNER_ADDRESS,
                tools: [...ACP_INTERACTIVE_OWNER_TOOLS],
                interactive: true,
            });
        }
        if (session === null) {
            if (!allowCreate) {
                const label = rawSessionId ?? requestedSessionName ?? "unknown";
                return throwSessionNotFound(label);
            }
            const created = await seam.createSession({
                workspaceId,
                ...(requestedSessionName !== undefined ? { name: requestedSessionName } : {}),
                ...(takeControl ? { owner: OWNER_ADDRESS } : {}),
                ...(plurnkMeta.persona !== undefined ? { persona: plurnkMeta.persona } : {}),
                ...(requestedScope !== null ? { capabilityScope: requestedScope } : {}),
                ...(plurnkMeta.visibility !== undefined ? { visibility: plurnkMeta.visibility } : {}),
            });
            if (takeControl) {
                if (typeof seam.acquireSessionControl === "function") {
                    await seam.acquireSessionControl({
                        workspaceId,
                        sessionId: created.sessionId,
                        controllerId: peer.controllerId,
                        owner: OWNER_ADDRESS,
                        interactive: peerPosture.interactive,
                        tools: [...peerPosture.tools],
                    });
                } else {
                    await seam.claimSessionOwner({
                        workspaceId,
                        sessionId: created.sessionId,
                        owner: OWNER_ADDRESS,
                        posture: { interactive: peerPosture.interactive, tools: [...peerPosture.tools] },
                    });
                }
            }
            session = await seam.readSession({
                workspaceId,
                identity: { id: created.sessionId },
            });
            if (session === null) throw new Error(`Failed to read newly created session ${created.sessionId}`);
        } else {
            let existingScope = session.capabilityScope ?? null;
            if (!isSessionCapabilitySubset(existingScope, derived.scope)) {
                return throwAcpInsufficientScope(
                    [`acp:${workspaceId}`],
                    `Session '${session.name}' holds capabilities outside the bearer token's capability scope.`,
                );
            }
            const syncBoundPeerSession = (updated: ApplicationSessionProjection): void => {
                for (const p of bindingOptions?.peers ?? [peer]) {
                    for (const s of p.sessions.values()) {
                        if (s.workspaceId === workspaceId && s.sessionId === updated.id) {
                            s.persona = updated.persona ?? null;
                            s.capabilityScope = updated.capabilityScope ?? null;
                            if (updated.visibility !== undefined) {
                                s.visibility = updated.visibility;
                            }
                        }
                    }
                }
            };
            const applyPersonaAndRefresh = async (
                targetPersona: string | null,
                options?: { readonly ignoreNotFound?: boolean },
            ): Promise<void> => {
                if (typeof seam.setSessionPersona !== "function") return;
                try {
                    await seam.setSessionPersona({
                        workspaceId,
                        sessionId: session!.id,
                        persona: targetPersona,
                    });
                } catch (err) {
                    const problem = extractProblemFromError(err);
                    if (options?.ignoreNotFound === true && problem !== null && problem.status === 404) {
                        return;
                    }
                    throw err;
                }
                const refreshed = await seam.readSession({
                    workspaceId,
                    identity: { id: session!.id },
                });
                if (refreshed !== null) {
                    session = refreshed;
                } else {
                    session = { ...session!, persona: targetPersona };
                }
                existingScope = session.capabilityScope ?? null;
                syncBoundPeerSession(session);
            };

            const currentPersona = session.persona ?? null;
            const reclampExistingPersona =
                currentPersona !== null &&
                (plurnkMeta.persona === currentPersona || (plurnkMeta.persona === undefined && takeControl));
            if (reclampExistingPersona) {
                await applyPersonaAndRefresh(currentPersona, {
                    ignoreNotFound: plurnkMeta.persona === undefined,
                });
            }

            if (plurnkMeta.attenuate === true && plurnkMeta.scopes !== undefined) {
                const targetScope = intersectSessionCapabilityScopes(existingScope, requestedScope);
                if (!isSessionCapabilitySubset(existingScope, targetScope)) {
                    if (typeof seam.attenuateSessionCapabilityScope === "function") {
                        const attenuated = await seam.attenuateSessionCapabilityScope({
                            workspaceId,
                            sessionId: session.id,
                            capabilityScope: targetScope,
                        });
                        session = { ...session, capabilityScope: attenuated.capabilityScope };
                        existingScope = session.capabilityScope ?? null;
                        syncBoundPeerSession(session);
                    } else {
                        session = { ...session, capabilityScope: targetScope };
                        existingScope = targetScope;
                    }
                }
            } else if (
                plurnkMeta.scopes !== undefined &&
                !isSessionCapabilitySubset(existingScope, requestedScope)
            ) {
                return throwAcpInsufficientScope(
                    [`acp:${workspaceId}`],
                    `Session '${session.name}' holds capabilities outside the requested _meta.plurnk.scopes.`,
                );
            }
            if (
                plurnkMeta.persona !== undefined &&
                plurnkMeta.persona !== (session.persona ?? null)
            ) {
                await applyPersonaAndRefresh(plurnkMeta.persona);
            }
            if (
                plurnkMeta.visibility !== undefined &&
                plurnkMeta.visibility !== session.visibility &&
                typeof seam.setSessionVisibility === "function"
            ) {
                const updatedVis = await seam.setSessionVisibility({
                    workspaceId,
                    sessionId: session.id,
                    visibility: plurnkMeta.visibility,
                });
                session = { ...session, visibility: updatedVis.visibility };
                for (const p of bindingOptions?.peers ?? [peer]) {
                    for (const s of p.sessions.values()) {
                        if (s.workspaceId === workspaceId && s.sessionId === session.id) {
                            s.visibility = updatedVis.visibility;
                        }
                    }
                }
            }
            if (takeControl) {
                if (session.archivedAt !== null) {
                    await seam.setSessionArchived({
                        workspaceId,
                        sessionId: session.id,
                        archived: false,
                    });
                }
                if (existingPeerSession?.control !== true || explicitPosture) {
                    if (typeof seam.acquireSessionControl === "function") {
                        await seam.acquireSessionControl({
                            workspaceId,
                            sessionId: session.id,
                            controllerId: peer.controllerId,
                            owner: OWNER_ADDRESS,
                            interactive: peerPosture.interactive,
                            tools: [...peerPosture.tools],
                        });
                    } else {
                        await seam.claimSessionOwner({
                            workspaceId,
                            sessionId: session.id,
                            owner: OWNER_ADDRESS,
                            posture: { interactive: peerPosture.interactive, tools: [...peerPosture.tools] },
                        });
                    }
                }
            }
        }

        if (plurnkMeta.reference !== undefined && typeof seam.bindSessionReference === "function") {
            await seam.bindSessionReference({
                workspaceId,
                sessionId: session.id,
                namespace: plurnkMeta.reference.namespace,
                reference: plurnkMeta.reference.reference,
            });
        }
        if (bindingOptions?.actorDirectory !== undefined && callerIdentity.claims !== undefined) {
            await bindingOptions.actorDirectory.autoUpsertActorClaims(workspaceId, callerIdentity.claims);
        }
    }

    const visibility: SessionVisibility =
        session.visibility ??
        (typeof seam.readSessionVisibility === "function"
            ? (await seam.readSessionVisibility({ workspaceId, sessionId: session.id }).catch(() => null))?.visibility
            : undefined) ??
        "workspace";
    const isolatedActorId = computeIsolatedActorId(
        peerCapabilities,
        wsTarget,
        visibility,
        callerIdentity.principalId,
    );

    const canonicalSessionId = formatSessionId(workspaceId, session.name);
    const acpSessionId = rawSessionId !== undefined && rawSessionId.length > 0 ? rawSessionId : canonicalSessionId;
    const existingBound = peer.sessions.get(acpSessionId) ?? peer.sessions.get(canonicalSessionId);
    const translator =
        existingBound !== undefined &&
        existingBound.workspaceId === workspaceId &&
        existingBound.sessionId === session.id &&
        existingBound.acpSessionId === acpSessionId
            ? existingBound.translator
            : new SessionTranslator({
                  acpSessionId,
                  workspaceId,
                  sessionId: session.id,
                  sessionName: session.name,
                  origin,
                  supportsRewind: peer.supportsRewind === true,
                  ...(plurnkMeta.reasoning !== undefined ? { reasoningMode: plurnkMeta.reasoning } : {}),
                  ...(plurnkMeta.bodies !== undefined ? { bodiesMode: plurnkMeta.bodies } : {}),
                  ...(historyPageChars !== undefined ? { historyPageChars } : {}),
              });
    translator.configureModes({
        supportsRewind: peer.supportsRewind === true,
        ...(plurnkMeta.reasoning !== undefined ? { reasoning: plurnkMeta.reasoning } : {}),
        ...(plurnkMeta.bodies !== undefined ? { bodies: plurnkMeta.bodies } : {}),
    });

    const bound: BoundSession = {
        acpSessionId,
        workspaceId,
        workspaceName,
        projectRoot,
        projectLabel,
        sessionId: session.id,
        sessionName: session.name,
        persona: session.persona ?? null,
        capabilityScope: session.capabilityScope ?? null,
        visibility,
        control: peerControl,
        ...(isolatedActorId !== undefined ? { isolatedActorId } : {}),
        ...(existingBound?.deliveredMessageIds !== undefined
            ? { deliveredMessageIds: existingBound.deliveredMessageIds }
            : {}),
        translator,
        background: isolatedActorId !== undefined ? [] : (existingBound?.background ?? []),
        foregroundState: existingBound?.foregroundState ?? "idle",
    };
    peer.sessions.set(acpSessionId, bound);
    if (canonicalSessionId !== acpSessionId) {
        peer.sessions.set(canonicalSessionId, bound);
    }
    return bound;
};
