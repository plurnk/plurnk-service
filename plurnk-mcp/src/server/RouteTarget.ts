// {§mcp-http-server} — Non-mutating workspace and session route resolution for `/mcp[/<workspace>[/<session>]]`.

import {
    Problems,
    SESSION_NAME,
    deriveWorkspaceSessionCapabilityScope,
    effectiveWorkspaceEntryAccess,
    effectiveWorkspaceFileAccess,
    hasWorkspaceSessionAccess,
    isSessionCapabilitySubset,
    isWorkspaceFullAuthority,
    validateWorkspaceName,
    type InsufficientScopeRefusal,
    type PrincipalCapabilities,
    type SessionCapabilityScope,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { McpRouteTarget } from "./EventBus.ts";
import { mcpHttpProblem } from "./HttpExchange.ts";

export interface ResolveMcpRouteOptions {
    readonly capabilities?: PrincipalCapabilities | null;
    readonly activateWorkspace?: boolean;
    readonly buildInsufficientScope?: (
        requiredScopes: readonly string[],
        detail?: string,
    ) => InsufficientScopeRefusal;
}

const buildInsufficientScopeError = (
    options: ResolveMcpRouteOptions,
    requiredScopes: readonly string[],
    detail?: string,
): Error => {
    const refusal = options.buildInsufficientScope?.(requiredScopes, detail);
    const problem =
        refusal?.problem ??
        mcpHttpProblem(
            "insufficient-scope",
            403,
            detail ?? `The bearer token lacks the required capability scope (${requiredScopes.join(" ")}).`,
            { requiredScopes: [...requiredScopes], stage: "authorization", retryable: false },
        );
    const err = new Error(problem.detail);
    Object.assign(err, {
        problem,
        ...(refusal !== undefined ? { challenge: refusal.challenge } : {}),
    });
    return err;
};

const buildRouteProblemError = (
    slug: string,
    status: number,
    detail: string,
    fields: Readonly<Record<string, unknown>> = {},
): Error => {
    const problem = mcpHttpProblem(slug, status, detail, {
        stage: "routing",
        retryable: false,
        ...fields,
    });
    const err = new Error(problem.detail);
    Object.assign(err, { problem });
    return err;
};

const assertValidSessionSegment = (
    sessionSegment: string,
    workspaceId: number | null,
): { readonly kind: "id"; readonly id: number } | { readonly kind: "name"; readonly name: string } => {
    if (sessionSegment === "_plurnk") {
        throw buildRouteProblemError(
            "session-reserved",
            400,
            "Session '_plurnk' is reserved for internal daemon operations and cannot be addressed over /mcp.",
            { ...(workspaceId !== null ? { workspaceId } : {}), session: "_plurnk" },
        );
    }
    if (/^[1-9]\d*$/u.test(sessionSegment)) {
        return { kind: "id", id: Number(sessionSegment) };
    }
    if (!SESSION_NAME.test(sessionSegment)) {
        throw buildRouteProblemError(
            "session-name-invalid",
            400,
            `Session name '${sessionSegment}' must match ${SESSION_NAME.source.slice(1, -1)}.`,
            { ...(workspaceId !== null ? { workspaceId } : {}), session: sessionSegment },
        );
    }
    return { kind: "name", name: sessionSegment };
};

const canAccessWorkspaceTarget = (
    capabilities: PrincipalCapabilities | null,
    target: { readonly id?: number | null; readonly name?: string | null },
): boolean => {
    if (capabilities === null) return true;
    return (
        hasWorkspaceSessionAccess(capabilities, target) ||
        effectiveWorkspaceEntryAccess(capabilities, target) !== "none"
    );
};

export const resolveMcpRouteTarget = async (
    seam: ApplicationPort,
    workspaceSegment?: string,
    sessionSegment?: string,
    options: ResolveMcpRouteOptions = {},
): Promise<McpRouteTarget> => {
    const capabilities = options.capabilities ?? null;
    const hasGlobalCreateAuthority =
        capabilities === null || capabilities.acp || capabilities.fullAuthority;

    let workspaceId: number | null = null;
    let workspaceName = "default";
    let pendingWorkspaceName: string | undefined;

    if (workspaceSegment !== undefined) {
        if (/^[1-9]\d*$/u.test(workspaceSegment)) {
            const attached = await seam.attachWorkspace({ workspaceId: Number(workspaceSegment) });
            workspaceId = attached.workspaceId;
            workspaceName = attached.workspaceName;
        } else {
            const validated = validateWorkspaceName(workspaceSegment, "workspace");
            if (!validated.ok) {
                throw buildRouteProblemError("workspace-name-invalid", 400, validated.detail, {
                    workspace: workspaceSegment,
                });
            }
            try {
                const attached = await seam.attachWorkspace({ name: workspaceSegment });
                workspaceId = attached.workspaceId;
                workspaceName = attached.workspaceName;
            } catch (cause) {
                const problem = Problems.fromError(cause);
                if (problem !== null && problem.status === 404) {
                    const pendingTarget = { id: null, name: workspaceSegment };
                    if (!hasGlobalCreateAuthority && !canAccessWorkspaceTarget(capabilities, pendingTarget)) {
                        throw buildInsufficientScopeError(options, [
                            "acp",
                            `acp:${workspaceSegment}`,
                            `session:${workspaceSegment}`,
                            `files:read:${workspaceSegment}`,
                            `entries:read:${workspaceSegment}`,
                        ]);
                    }
                    workspaceId = null;
                    workspaceName = workspaceSegment;
                    pendingWorkspaceName = workspaceSegment;
                } else {
                    throw cause;
                }
            }
        }
    } else {
        try {
            const attached = await seam.attachWorkspace({ name: "default" });
            if (canAccessWorkspaceTarget(capabilities, { id: attached.workspaceId, name: attached.workspaceName })) {
                workspaceId = attached.workspaceId;
                workspaceName = attached.workspaceName;
            }
        } catch (cause) {
            const problem = Problems.fromError(cause);
            if (problem === null || problem.status !== 404) {
                throw cause;
            }
        }
        if (workspaceId === null) {
            const existing = await seam.listWorkspaces({ archived: false });
            const matching =
                capabilities === null
                    ? existing[0]
                    : existing.find((ws) => hasWorkspaceSessionAccess(capabilities, { id: ws.id, name: ws.name })) ??
                      existing.find(
                          (ws) => effectiveWorkspaceEntryAccess(capabilities, { id: ws.id, name: ws.name }) !== "none",
                      );
            if (matching !== undefined) {
                workspaceId = matching.id;
                workspaceName = matching.name;
            } else if (
                hasGlobalCreateAuthority ||
                canAccessWorkspaceTarget(capabilities, { id: null, name: "default" })
            ) {
                workspaceId = null;
                workspaceName = "default";
                pendingWorkspaceName = "default";
            } else {
                throw buildInsufficientScopeError(options, ["acp", "session", "files:read", "entries:read"]);
            }
        }
    }

    const wsTarget = {
        id: workspaceId,
        name: pendingWorkspaceName ?? workspaceName,
    };
    const scopeQualifier = workspaceId !== null ? String(workspaceId) : (pendingWorkspaceName ?? workspaceName);
    const hasSessionAccess =
        capabilities === null ? true : hasWorkspaceSessionAccess(capabilities, wsTarget);
    const fileLevel =
        capabilities === null ? "write" : effectiveWorkspaceFileAccess(capabilities, wsTarget);
    const hasFilesReadAccess = fileLevel === "read" || fileLevel === "write";
    const entryLevel =
        capabilities === null ? "write" : effectiveWorkspaceEntryAccess(capabilities, wsTarget);
    const hasEntriesReadAccess = entryLevel === "read" || entryLevel === "write";
    const fullWorkspaceAuthority =
        capabilities === null ? true : isWorkspaceFullAuthority(capabilities, wsTarget);

    if (!hasSessionAccess && !hasEntriesReadAccess) {
        throw buildInsufficientScopeError(options, [
            `acp:${scopeQualifier}`,
            `session:${scopeQualifier}`,
            `files:read:${scopeQualifier}`,
            `entries:read:${scopeQualifier}`,
        ]);
    }

    let capabilityScope: SessionCapabilityScope;
    if (capabilities === null) {
        capabilityScope = null;
    } else if (hasSessionAccess) {
        const derived = deriveWorkspaceSessionCapabilityScope(capabilities, wsTarget);
        capabilityScope = derived.allowed ? derived.scope : [];
    } else if (fileLevel === "write") {
        capabilityScope = ["files:write"];
    } else if (fileLevel === "read") {
        capabilityScope = entryLevel === "write" ? ["files:read", "entries:write"] : ["files:read"];
    } else {
        capabilityScope = entryLevel === "write" ? ["entries:write"] : ["entries:read"];
    }

    if (workspaceId === null) {
        if (sessionSegment !== undefined) {
            if (!hasSessionAccess) {
                throw buildInsufficientScopeError(
                    options,
                    [`acp:${scopeQualifier}`, `session:${scopeQualifier}`],
                    "Pinning a session route (/mcp/<workspace>/<session>) requires session capability scope.",
                );
            }
            const parsedSession = assertValidSessionSegment(sessionSegment, null);
            if (parsedSession.kind === "id") {
                throw buildRouteProblemError(
                    "session-not-found",
                    404,
                    `Session ${parsedSession.id} does not exist in workspace '${workspaceName}'.`,
                    { workspace: workspaceName, sessionId: parsedSession.id },
                );
            }
            return {
                workspaceId: null,
                workspaceName,
                ...(pendingWorkspaceName !== undefined ? { pendingWorkspaceName } : {}),
                sessionId: null,
                pinnedSessionName: parsedSession.name,
                isPinnedSession: true,
                hasSessionAccess,
                hasFilesReadAccess,
                hasEntriesReadAccess,
                isFullWorkspaceAuthority: fullWorkspaceAuthority,
                hasGlobalCreateAuthority,
                capabilityScope,
            };
        }
        return {
            workspaceId: null,
            workspaceName,
            ...(pendingWorkspaceName !== undefined ? { pendingWorkspaceName } : {}),
            sessionId: null,
            isPinnedSession: false,
            hasSessionAccess,
            hasFilesReadAccess,
            hasEntriesReadAccess,
            isFullWorkspaceAuthority: fullWorkspaceAuthority,
            hasGlobalCreateAuthority,
            capabilityScope,
        };
    }

    if (options.activateWorkspace !== false) {
        await seam.activateWorkspace({ workspaceId });
    }

    if (sessionSegment !== undefined) {
        if (!hasSessionAccess) {
            throw buildInsufficientScopeError(
                options,
                [`acp:${workspaceId}`, `session:${workspaceId}`],
                "Pinning a session route (/mcp/<workspace>/<session>) requires session capability scope.",
            );
        }
        const parsedSession = assertValidSessionSegment(sessionSegment, workspaceId);
        if (parsedSession.kind === "id") {
            const existing = await seam.readSession({
                workspaceId,
                identity: { id: parsedSession.id },
            });
            if (existing === null) {
                throw buildRouteProblemError(
                    "session-not-found",
                    404,
                    `Session ${parsedSession.id} does not exist in workspace ${workspaceId}.`,
                    { workspaceId, sessionId: parsedSession.id },
                );
            }
            if (existing.origin !== "model") {
                throw buildRouteProblemError(
                    "session-reserved",
                    400,
                    `Session '${existing.name}' is reserved for internal daemon operations and cannot be addressed over /mcp.`,
                    { workspaceId, sessionId: existing.id, session: existing.name },
                );
            }
            if (!isSessionCapabilitySubset(existing.capabilityScope ?? null, capabilityScope)) {
                throw buildInsufficientScopeError(
                    options,
                    [`acp:${workspaceId}`],
                    `Session '${existing.name}' holds capabilities outside the bearer token's capability scope.`,
                );
            }
            return {
                workspaceId,
                workspaceName,
                sessionId: existing.id,
                pinnedSessionName: existing.name,
                isPinnedSession: true,
                hasSessionAccess,
                hasFilesReadAccess,
                hasEntriesReadAccess,
                isFullWorkspaceAuthority: fullWorkspaceAuthority,
                hasGlobalCreateAuthority,
                capabilityScope,
            };
        }

        const existing = await seam.readSession({
            workspaceId,
            identity: { name: parsedSession.name },
        });
        if (existing !== null) {
            if (existing.origin !== "model") {
                throw buildRouteProblemError(
                    "session-reserved",
                    400,
                    `Session '${existing.name}' is reserved for internal daemon operations and cannot be addressed over /mcp.`,
                    { workspaceId, sessionId: existing.id, session: existing.name },
                );
            }
            if (!isSessionCapabilitySubset(existing.capabilityScope ?? null, capabilityScope)) {
                throw buildInsufficientScopeError(
                    options,
                    [`acp:${workspaceId}`],
                    `Session '${existing.name}' holds capabilities outside the bearer token's capability scope.`,
                );
            }
            return {
                workspaceId,
                workspaceName,
                sessionId: existing.id,
                pinnedSessionName: existing.name,
                isPinnedSession: true,
                hasSessionAccess,
                hasFilesReadAccess,
                hasEntriesReadAccess,
                isFullWorkspaceAuthority: fullWorkspaceAuthority,
                hasGlobalCreateAuthority,
                capabilityScope,
            };
        }

        // Named session does not exist yet: defer session creation until the first `send` call.
        return {
            workspaceId,
            workspaceName,
            sessionId: null,
            pinnedSessionName: parsedSession.name,
            isPinnedSession: true,
            hasSessionAccess,
            hasFilesReadAccess,
            hasEntriesReadAccess,
            isFullWorkspaceAuthority: fullWorkspaceAuthority,
            hasGlobalCreateAuthority,
            capabilityScope,
        };
    }

    return {
        workspaceId,
        workspaceName,
        sessionId: null,
        isPinnedSession: false,
        hasSessionAccess,
        hasFilesReadAccess,
        hasEntriesReadAccess,
        isFullWorkspaceAuthority: fullWorkspaceAuthority,
        hasGlobalCreateAuthority,
        capabilityScope,
    };
};
