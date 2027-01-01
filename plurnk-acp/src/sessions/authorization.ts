// {§acp-daemon-client} {§acp-actor-isolation} Workspace resolution, principal capability checks, caller identity, and session lookup.

import { RequestError } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    actorsMatch,
    createInsufficientScopeRefusal,
    deriveWorkspaceSessionCapabilityScope,
    evaluatePrincipalCapabilities,
    formatExteriorActorInput,
    hasAnyActorAccess,
    hasAnySessionAccess,
    intersectSessionCapabilityScopes,
    isDefaultExteriorActor,
    isSessionCapabilitySubset,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    normalizeSessionCapabilityScope,
    parseExteriorActor,
    sanitizeActorHandle,
    type ApplicationSessionProjection,
    type ExteriorActorInput,
    type ExteriorActorProfile,
    type PrincipalCapabilities,
    type SessionCapabilityScope,
    type SessionVisibility,
    type WorkspaceScopeTarget,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { VerifiedActorClaims } from "../actors.ts";
import {
    extractPlurnkMeta,
    extractProblemFromError,
    formatSessionId,
    parseSessionId,
    toRequestError,
} from "./metadata.ts";

export const resolveWorkspace = async (
    seam: ApplicationPort,
    cwd: string | undefined,
    workspaceIdHint: number | undefined,
    workspaceNameHint: string | undefined,
    createIfMissing: boolean,
    explicitProjectRoot?: string | null,
    config?: Readonly<Record<string, string>>,
): Promise<{
    readonly workspaceId: number;
    readonly workspaceName: string;
    readonly projectRoot: string | null;
    readonly projectLabel: string | null;
}> => {
    if (workspaceIdHint !== undefined) {
        const attached = await seam.attachWorkspace({ workspaceId: workspaceIdHint });
        return {
            workspaceId: attached.workspaceId,
            workspaceName: attached.workspaceName,
            projectRoot: attached.projectRoot ?? null,
            projectLabel: attached.projectLabel ?? null,
        };
    }

    const effectiveProjectRoot = explicitProjectRoot !== undefined
        ? (explicitProjectRoot === "" ? null : explicitProjectRoot)
        : typeof cwd === "string" && cwd.length > 0 && cwd !== "/"
          ? cwd
          : undefined;

    if (workspaceNameHint !== undefined && workspaceNameHint.length > 0) {
        try {
            const attached = await seam.attachWorkspace({ name: workspaceNameHint });
            return {
                workspaceId: attached.workspaceId,
                workspaceName: attached.workspaceName,
                projectRoot: attached.projectRoot ?? null,
                projectLabel: attached.projectLabel ?? null,
            };
        } catch (err) {
            const problem = extractProblemFromError(err);
            if (!createIfMissing || (problem !== null && problem.status !== 404)) {
                throw err;
            }
            const created = await seam.createWorkspace({
                name: workspaceNameHint,
                ...(effectiveProjectRoot !== undefined ? { projectRoot: effectiveProjectRoot } : {}),
                ...(config !== undefined ? { config } : {}),
            });
            return {
                workspaceId: created.workspaceId,
                workspaceName: created.workspaceName,
                projectRoot: created.projectRoot ?? null,
                projectLabel: created.projectLabel ?? null,
            };
        }
    }

    if (effectiveProjectRoot !== undefined && effectiveProjectRoot !== null) {
        try {
            const attached = await seam.attachWorkspace({ projectRoot: effectiveProjectRoot });
            return {
                workspaceId: attached.workspaceId,
                workspaceName: attached.workspaceName,
                projectRoot: attached.projectRoot ?? null,
                projectLabel: attached.projectLabel ?? null,
            };
        } catch (err) {
            const problem = extractProblemFromError(err);
            if (!createIfMissing || (problem !== null && problem.status !== 404)) {
                throw err;
            }
            const created = await seam.createWorkspace({
                projectRoot: effectiveProjectRoot,
                ...(config !== undefined ? { config } : {}),
            });
            return {
                workspaceId: created.workspaceId,
                workspaceName: created.workspaceName,
                projectRoot: created.projectRoot ?? null,
                projectLabel: created.projectLabel ?? null,
            };
        }
    }

    try {
        const attached = await seam.attachWorkspace({ name: "default" });
        return {
            workspaceId: attached.workspaceId,
            workspaceName: attached.workspaceName,
            projectRoot: attached.projectRoot ?? null,
            projectLabel: attached.projectLabel ?? null,
        };
    } catch (err) {
        const problem = extractProblemFromError(err);
        if (!createIfMissing || (problem !== null && problem.status !== 404)) {
            throw err;
        }
        const created = await seam.createWorkspace({
            name: "default",
            ...(config !== undefined ? { config } : {}),
        });
        return {
            workspaceId: created.workspaceId,
            workspaceName: created.workspaceName,
            projectRoot: created.projectRoot ?? null,
            projectLabel: created.projectLabel ?? null,
        };
    }
};

export const throwAcpInsufficientScope = (
    requiredScopes: readonly string[],
    detail?: string,
): never => {
    throw toRequestError({
        problem: createInsufficientScopeRefusal({
            domain: "acp",
            requiredScopes,
            ...(detail === undefined ? {} : { detail }),
        }).problem,
    });
};

export const evaluatePeerCapabilities = (
    seam: ApplicationPort,
    scopes: readonly string[] | undefined,
): PrincipalCapabilities => {
    const evaluated = evaluatePrincipalCapabilities(scopes, {
        scopesSupported: seam.credentials.face()?.scopesSupported,
    });
    if (!evaluated.ok) {
        return throwAcpInsufficientScope(evaluated.requiredScopes);
    }
    return evaluated.capabilities;
};

export const workspaceScopeTarget = (
    workspaceId: number,
    workspaceName?: string,
): WorkspaceScopeTarget =>
    workspaceName !== undefined && workspaceName.length > 0
        ? { id: workspaceId, name: workspaceName }
        : workspaceId;

const workspaceTargetSuffix = (wsTarget: WorkspaceScopeTarget): string =>
    typeof wsTarget === "number"
        ? String(wsTarget)
        : typeof wsTarget.id === "number"
          ? String(wsTarget.id)
          : (wsTarget.name ?? "");

export const canPeerDelegateInWorkspace = (
    seam: ApplicationPort,
    capabilities: PrincipalCapabilities,
    canDelegateActor: boolean,
    wsTarget?: WorkspaceScopeTarget,
): boolean => {
    if (seam.credentials?.face() === null && !capabilities.hasRecognizedCapability) return true;
    if (canDelegateActor) return true;
    if (!capabilities.hasRecognizedCapability) return false;
    if (capabilities.acp) return true;
    return wsTarget !== undefined && isWorkspaceFullAuthority(capabilities, wsTarget);
};

export interface ResolvedCallerIdentity {
    readonly principalId: string;
    readonly actorProfile?: ExteriorActorProfile;
    readonly isDelegatedExteriorActor: boolean;
    readonly claims?: VerifiedActorClaims;
}

export const resolveCallerIdentity = (
    seam: ApplicationPort,
    identity: {
        readonly subject?: string | null;
        readonly handle?: string;
        readonly name?: string;
        readonly picture?: string;
        readonly locale?: string;
        readonly zoneinfo?: string;
        readonly canDelegateActor?: boolean;
        readonly scopes?: readonly string[];
        readonly wsTarget?: WorkspaceScopeTarget;
    },
    explicitActor?: ExteriorActorInput,
): ResolvedCallerIdentity => {
    const authActive = seam.credentials?.face() !== null || identity.scopes !== undefined;
    const verifiedSubject = identity.subject ?? null;
    const verifiedHandle = identity.handle;
    const verifiedName = identity.name;
    const canDelegateActor = identity.canDelegateActor === true;
    const evaluatedIdentity = authActive
        ? evaluatePrincipalCapabilities(identity.scopes, {
              scopesSupported: seam.credentials?.face()?.scopesSupported,
          })
        : null;

    let principalId: string;
    let actorProfile: ExteriorActorProfile | undefined;
    let subjectMatches = false;

    if (explicitActor !== undefined) {
        const parsedActor = parseExteriorActor(explicitActor, "acp");
        if (parsedActor === null) {
            const formatted = formatExteriorActorInput(explicitActor);
            const problem = Problems.create(
                "acp",
                "actor-invalid",
                400,
                `Invalid exterior actor '${formatted}'.`,
            );
            throw new RequestError(-32602, problem.detail, { ...problem, problem });
        }
        subjectMatches = verifiedSubject !== null && actorsMatch(explicitActor, verifiedSubject);
        const canDelegate =
            !authActive ||
            canDelegateActor ||
            (evaluatedIdentity !== null &&
                evaluatedIdentity.ok &&
                canPeerDelegateInWorkspace(
                    seam,
                    evaluatedIdentity.capabilities,
                    canDelegateActor,
                    identity.wsTarget,
                ));
        const delegatedAllowed = canDelegate && !isDefaultExteriorActor(parsedActor.id);
        if (authActive && !subjectMatches && !delegatedAllowed) {
            const problem = Problems.create(
                "acp",
                "actor-not-authorized",
                403,
                `Actor '${parsedActor.id}' does not match authenticated subject '${verifiedSubject ?? ""}'.`,
            );
            throw new RequestError(-32000, problem.detail, { ...problem, problem });
        }
        principalId = parsedActor.id;
        if (!isDefaultExteriorActor(principalId)) {
            const explicitHandleProvided =
                typeof explicitActor === "object" &&
                explicitActor !== null &&
                explicitActor.handle !== undefined &&
                explicitActor.handle !== null;
            const explicitNameProvided =
                typeof explicitActor === "object" &&
                explicitActor !== null &&
                explicitActor.name !== undefined &&
                explicitActor.name !== null;
            const effectiveName = explicitNameProvided
                ? parsedActor.name
                : subjectMatches
                  ? verifiedName
                  : parsedActor.name;
            const effectiveHandle = explicitHandleProvided
                ? parsedActor.handle
                : subjectMatches && verifiedHandle !== undefined
                  ? verifiedHandle
                  : parsedActor.handle;
            actorProfile = {
                id: principalId,
                handle: effectiveHandle,
                ...(effectiveName !== undefined ? { name: effectiveName } : {}),
            };
        }
    } else if (verifiedSubject !== null && verifiedSubject.trim().length > 0) {
        const parsedSubject = parseExteriorActor(verifiedSubject, "acp");
        const fallbackSubject = verifiedSubject.replace(/^acp:\/\//u, "").trim();
        principalId = parsedSubject?.id ?? (fallbackSubject.length > 0 ? fallbackSubject : "operator");
        subjectMatches = true;
        if (!isDefaultExteriorActor(principalId)) {
            actorProfile = {
                id: principalId,
                handle: verifiedHandle ?? parsedSubject?.handle ?? sanitizeActorHandle(principalId) ?? "actor",
                ...(verifiedName !== undefined ? { name: verifiedName } : {}),
            };
        }
    } else {
        principalId = "operator";
    }

    if (authActive) {
        if (
            evaluatedIdentity !== null &&
            evaluatedIdentity.ok &&
            !evaluatedIdentity.capabilities.acp &&
            !evaluatedIdentity.capabilities.fullAuthority &&
            !hasAnySessionAccess(evaluatedIdentity.capabilities) &&
            hasAnyActorAccess(evaluatedIdentity.capabilities) &&
            (verifiedSubject === null || isDefaultExteriorActor(principalId))
        ) {
            const problem = Problems.create(
                "acp",
                "actor-not-authorized",
                403,
                "Actor participant tokens require a non-default verified subject.",
            );
            throw new RequestError(-32000, problem.detail, { ...problem, problem });
        }
    }

    const isDelegatedExteriorActor =
        explicitActor !== undefined && !subjectMatches && !isDefaultExteriorActor(principalId);
    const claims: VerifiedActorClaims | undefined = !isDefaultExteriorActor(principalId)
        ? {
              id: principalId,
              ...(actorProfile?.handle !== undefined ? { handle: actorProfile.handle } : {}),
              ...(actorProfile?.name !== undefined ? { name: actorProfile.name } : {}),
              ...(subjectMatches && identity.picture !== undefined ? { picture: identity.picture } : {}),
              ...(subjectMatches && identity.locale !== undefined ? { locale: identity.locale } : {}),
              ...(subjectMatches && identity.zoneinfo !== undefined ? { zoneinfo: identity.zoneinfo } : {}),
          }
        : undefined;

    return {
        principalId,
        ...(actorProfile !== undefined ? { actorProfile } : {}),
        isDelegatedExteriorActor,
        ...(claims !== undefined ? { claims } : {}),
    };
};

export const computeIsolatedActorId = (
    capabilities: PrincipalCapabilities,
    wsTarget: WorkspaceScopeTarget,
    visibility: SessionVisibility | undefined,
    principalId: string,
): string | undefined => {
    if (capabilities.acp || capabilities.fullAuthority || isWorkspaceFullAuthority(capabilities, wsTarget)) {
        return undefined;
    }
    const actorOnly = isWorkspaceActorOnlyPrincipal(capabilities, wsTarget);
    if (!actorOnly && (visibility ?? "workspace") !== "actor") {
        return undefined;
    }
    if (isDefaultExteriorActor(principalId)) {
        const problem = Problems.create(
            "acp",
            "actor-not-authorized",
            403,
            "Actor-isolated session access requires a non-default verified actor identity.",
        );
        throw new RequestError(-32000, problem.detail, { ...problem, problem });
    }
    return principalId;
};

export const assertPeerWorkspaceCeiling = (
    seam: ApplicationPort,
    scopes: readonly string[] | undefined,
    wsTarget: WorkspaceScopeTarget,
): { readonly capabilities: PrincipalCapabilities; readonly ceiling: SessionCapabilityScope } => {
    const suffix = workspaceTargetSuffix(wsTarget);
    const capabilities = evaluatePeerCapabilities(seam, scopes);
    const derived = deriveWorkspaceSessionCapabilityScope(capabilities, wsTarget);
    if (!derived.allowed) {
        return throwAcpInsufficientScope([`acp:${suffix}`, `session:${suffix}`]);
    }
    return { capabilities, ceiling: derived.scope };
};

export const assertPeerSessionCeiling = (
    seam: ApplicationPort,
    scopes: readonly string[] | undefined,
    wsTarget: WorkspaceScopeTarget,
    sessionScope: SessionCapabilityScope,
    sessionName?: string,
): { readonly capabilities: PrincipalCapabilities; readonly ceiling: SessionCapabilityScope } => {
    const suffix = workspaceTargetSuffix(wsTarget);
    const { capabilities, ceiling } = assertPeerWorkspaceCeiling(seam, scopes, wsTarget);
    if (!isSessionCapabilitySubset(sessionScope, ceiling)) {
        return throwAcpInsufficientScope(
            [`acp:${suffix}`],
            sessionName !== undefined
                ? `Session '${sessionName}' holds capabilities outside the bearer token's capability scope.`
                : "Target session holds capabilities outside the bearer token's capability scope.",
        );
    }
    return { capabilities, ceiling };
};

export const parseRequestedSessionScope = (
    requestedScopes: readonly string[] | undefined,
    ceiling: SessionCapabilityScope,
    workspaceId: number,
): SessionCapabilityScope => {
    if (requestedScopes === undefined) {
        return ceiling;
    }
    const normalized = normalizeSessionCapabilityScope(requestedScopes);
    if (!normalized.ok) {
        const problem = Problems.create(
            "acp",
            "capability-scope-invalid",
            400,
            `Invalid _meta.plurnk.scopes: ${normalized.malformedScopes.join(", ")}.`,
            {
                malformedScopes: [...normalized.malformedScopes],
                retryable: false,
            },
        );
        throw new RequestError(-32602, `${problem.detail} (capability-scope-invalid)`, {
            ...problem,
            problem,
        });
    }
    if (!isSessionCapabilitySubset(normalized.scope, ceiling)) {
        return throwAcpInsufficientScope(
            [`acp:${workspaceId}`],
            "Requested _meta.plurnk.scopes exceed the bearer token's capability scope.",
        );
    }
    return intersectSessionCapabilityScopes(ceiling, normalized.scope);
};

export const assertPeerWorkspaceFullAuthority = (
    seam: ApplicationPort,
    scopes: readonly string[] | undefined,
    wsTarget: WorkspaceScopeTarget,
): void => {
    const suffix = workspaceTargetSuffix(wsTarget);
    const capabilities = evaluatePeerCapabilities(seam, scopes);
    if (!isWorkspaceFullAuthority(capabilities, wsTarget)) {
        throwAcpInsufficientScope([`acp:${suffix}`]);
    }
};

export const throwSessionNotFound = (sessionId: string): never => {
    const problem = Problems.create("acp", "session-not-found", 404, `Session '${sessionId}' does not exist.`);
    throw new RequestError(
        -32002,
        `Session '${sessionId}' does not exist. (session-not-found)`,
        { sessionId, ...problem, problem },
    );
};

export const lookupSessionTarget = async (
    seam: ApplicationPort,
    rawSessionId: string,
    cwd?: string,
    meta?: unknown,
    activeScopes?: readonly string[],
    options?: { readonly allowActorParticipant?: boolean },
): Promise<{
    readonly workspaceId: number;
    readonly workspaceName: string;
    readonly projectRoot: string | null;
    readonly projectLabel: string | null;
    readonly session: ApplicationSessionProjection;
    readonly canonicalSessionId: string;
}> => {
    const plurnkMeta = extractPlurnkMeta(meta);
    let workspaceId: number;
    let workspaceName: string;
    let projectRoot: string | null = null;
    let projectLabel: string | null = null;
    let requestedSessionName: string;

    if (rawSessionId.includes("#")) {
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
    } else if (rawSessionId.length > 0) {
        const ref = await seam.readSessionReference({ namespace: "acp", reference: rawSessionId });
        if (ref !== null) {
            let attached: Awaited<ReturnType<ApplicationPort["attachWorkspace"]>>;
            try {
                attached = await seam.attachWorkspace({ workspaceId: ref.workspaceId });
            } catch (err) {
                const problem = extractProblemFromError(err);
                if (problem !== null && problem.status === 404) {
                    return throwSessionNotFound(rawSessionId);
                }
                throw err;
            }
            const session = await seam.readSession({
                workspaceId: ref.workspaceId,
                identity: { id: ref.sessionId },
            });
            if (session === null) {
                return throwSessionNotFound(rawSessionId);
            }
            if (activeScopes !== undefined) {
                const wsTarget = workspaceScopeTarget(attached.workspaceId, attached.workspaceName);
                const caps = evaluatePeerCapabilities(seam, activeScopes);
                if (!(options?.allowActorParticipant === true && isWorkspaceActorOnlyPrincipal(caps, wsTarget))) {
                    assertPeerSessionCeiling(
                        seam,
                        activeScopes,
                        wsTarget,
                        session.capabilityScope ?? null,
                        session.name,
                    );
                }
            }
            return {
                workspaceId: attached.workspaceId,
                workspaceName: attached.workspaceName,
                projectRoot: attached.projectRoot ?? null,
                projectLabel: attached.projectLabel ?? null,
                session,
                canonicalSessionId: formatSessionId(attached.workspaceId, session.name),
            };
        }
        try {
            const resolved = await resolveWorkspace(
                seam,
                cwd,
                plurnkMeta.workspaceId,
                plurnkMeta.workspaceName,
                false,
                plurnkMeta.projectRoot,
                plurnkMeta.config,
            );
            workspaceId = resolved.workspaceId;
            workspaceName = resolved.workspaceName;
            projectRoot = resolved.projectRoot;
            projectLabel = resolved.projectLabel;
        } catch (err) {
            const problem = extractProblemFromError(err);
            if (problem !== null && problem.status === 404) {
                return throwSessionNotFound(rawSessionId);
            }
            throw err;
        }
        requestedSessionName = rawSessionId;
    } else {
        return throwSessionNotFound(rawSessionId);
    }

    const session = await seam.readSession({ workspaceId, identity: { name: requestedSessionName } });
    if (session === null) {
        return throwSessionNotFound(rawSessionId);
    }
    if (activeScopes !== undefined) {
        const wsTarget = workspaceScopeTarget(workspaceId, workspaceName);
        const caps = evaluatePeerCapabilities(seam, activeScopes);
        if (!(options?.allowActorParticipant === true && isWorkspaceActorOnlyPrincipal(caps, wsTarget))) {
            assertPeerSessionCeiling(
                seam,
                activeScopes,
                wsTarget,
                session.capabilityScope ?? null,
                session.name,
            );
        }
    }
    return {
        workspaceId,
        workspaceName,
        projectRoot,
        projectLabel,
        session,
        canonicalSessionId: formatSessionId(workspaceId, session.name),
    };
};
