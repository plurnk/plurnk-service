// {§mcp-http-server} — Workspace and session resolution for `/mcp[/<workspace>[/<session>]]`.

import {
    Problems,
    deriveWorkspaceSessionCapabilityScope,
    isSessionCapabilitySubset,
    type InsufficientScopeRefusal,
    type PrincipalCapabilities,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { McpRouteTarget } from "./EventBus.ts";
import { mcpHttpProblem } from "./HttpExchange.ts";

export interface ResolveMcpRouteOptions {
    readonly allowAutoCreate?: boolean;
    readonly capabilities?: PrincipalCapabilities | null;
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

export const resolveMcpRouteTarget = async (
    seam: ApplicationPort,
    workspaceSegment?: string,
    sessionSegment?: string,
    allowAutoCreateOrOptions: boolean | ResolveMcpRouteOptions = true,
): Promise<McpRouteTarget> => {
    const options: ResolveMcpRouteOptions =
        typeof allowAutoCreateOrOptions === "boolean"
            ? { allowAutoCreate: allowAutoCreateOrOptions }
            : allowAutoCreateOrOptions;
    const allowAutoCreate = options.allowAutoCreate ?? true;
    const capabilities = options.capabilities ?? null;
    const hasGlobalCreateAuthority =
        capabilities === null || capabilities.acp || capabilities.fullAuthority;
    const canCreateWorkspace = allowAutoCreate && hasGlobalCreateAuthority;

    let workspaceId: number;
    if (workspaceSegment !== undefined) {
        if (/^[1-9]\d*$/u.test(workspaceSegment)) {
            const attached = await seam.attachWorkspace({ workspaceId: Number(workspaceSegment) });
            workspaceId = attached.workspaceId;
        } else {
            try {
                const attached = await seam.attachWorkspace({ name: workspaceSegment });
                workspaceId = attached.workspaceId;
            } catch (cause) {
                const problem = Problems.fromError(cause);
                if (canCreateWorkspace && problem !== null && problem.status === 404) {
                    const created = await seam.createWorkspace({ name: workspaceSegment, projectRoot: null });
                    workspaceId = created.workspaceId;
                } else if (
                    allowAutoCreate &&
                    !hasGlobalCreateAuthority &&
                    problem !== null &&
                    problem.status === 404
                ) {
                    throw buildInsufficientScopeError(options, ["acp"]);
                } else {
                    throw cause;
                }
            }
        }
    } else {
        try {
            const attached = await seam.attachWorkspace({ name: "default" });
            workspaceId = attached.workspaceId;
        } catch (cause) {
            const problem = Problems.fromError(cause);
            if (problem !== null && problem.status === 404) {
                const existing = await seam.listWorkspaces({ archived: false });
                const matching =
                    capabilities === null
                        ? existing[0]
                        : existing.find((ws) => deriveWorkspaceSessionCapabilityScope(capabilities, ws.id).allowed) ??
                          existing[0];
                if (matching !== undefined) {
                    workspaceId = matching.id;
                } else if (canCreateWorkspace) {
                    const created = await seam.createWorkspace({ name: "default", projectRoot: null });
                    workspaceId = created.workspaceId;
                } else if (allowAutoCreate && !hasGlobalCreateAuthority) {
                    throw buildInsufficientScopeError(options, ["acp"]);
                } else {
                    throw cause;
                }
            } else {
                throw cause;
            }
        }
    }

    const derived =
        capabilities === null
            ? { allowed: true as const, scope: null }
            : deriveWorkspaceSessionCapabilityScope(capabilities, workspaceId);
    if (!derived.allowed) {
        throw buildInsufficientScopeError(options, [`acp:${workspaceId}`, `session:${workspaceId}`]);
    }
    const capabilityScope = derived.scope;

    await seam.activateWorkspace({ workspaceId });
    const runtimeSessionId = await seam.ensureRuntimeSession(workspaceId);

    if (sessionSegment !== undefined) {
        if (/^[1-9]\d*$/u.test(sessionSegment)) {
            const requestedId = Number(sessionSegment);
            const existing = await seam.readSession({ workspaceId, identity: { id: requestedId } });
            if (existing === null) {
                const err = new Error(`Session ${requestedId} does not exist in workspace ${workspaceId}.`);
                Object.assign(err, {
                    problem: mcpHttpProblem(
                        "session-not-found",
                        404,
                        `Session ${requestedId} does not exist in workspace ${workspaceId}.`,
                        { workspaceId, sessionId: requestedId, stage: "routing", retryable: false },
                    ),
                });
                throw err;
            }
            if (
                existing.origin === "model" &&
                !isSessionCapabilitySubset(existing.capabilityScope ?? null, capabilityScope)
            ) {
                throw buildInsufficientScopeError(
                    options,
                    [`acp:${workspaceId}`],
                    `Session '${existing.name}' holds capabilities outside the bearer token's capability scope.`,
                );
            }
            return {
                workspaceId,
                sessionId: existing.id,
                runtimeSessionId,
                isModelSession: existing.origin === "model",
                capabilityScope,
            };
        }
        if (sessionSegment === "_plurnk") {
            return {
                workspaceId,
                sessionId: runtimeSessionId,
                runtimeSessionId,
                isModelSession: false,
                capabilityScope,
            };
        }
        const existing = await seam.readSession({ workspaceId, identity: { name: sessionSegment } });
        if (existing !== null) {
            if (
                existing.origin === "model" &&
                !isSessionCapabilitySubset(existing.capabilityScope ?? null, capabilityScope)
            ) {
                throw buildInsufficientScopeError(
                    options,
                    [`acp:${workspaceId}`],
                    `Session '${existing.name}' holds capabilities outside the bearer token's capability scope.`,
                );
            }
            return {
                workspaceId,
                sessionId: existing.id,
                runtimeSessionId,
                isModelSession: existing.origin === "model",
                capabilityScope,
            };
        }
        if (!allowAutoCreate) {
            const err = new Error(`Session '${sessionSegment}' does not exist in workspace ${workspaceId}.`);
            Object.assign(err, {
                problem: mcpHttpProblem(
                    "session-not-found",
                    404,
                    `Session '${sessionSegment}' does not exist in workspace ${workspaceId}.`,
                    { workspaceId, session: sessionSegment, stage: "routing", retryable: false },
                ),
            });
            throw err;
        }
        const created = await seam.createSession({
            workspaceId,
            name: sessionSegment,
            ...(capabilityScope === null ? {} : { capabilityScope }),
        });
        return {
            workspaceId,
            sessionId: created.sessionId,
            runtimeSessionId,
            isModelSession: true,
            capabilityScope,
        };
    }

    if (capabilityScope !== null) {
        const sessions = await seam.listSessions(workspaceId, { archived: false });
        const compatible = sessions.find(
            (s) => s.origin === "model" && isSessionCapabilitySubset(s.capabilityScope ?? null, capabilityScope),
        );
        if (compatible !== undefined) {
            return {
                workspaceId,
                sessionId: compatible.id,
                runtimeSessionId,
                isModelSession: true,
                capabilityScope,
            };
        }
        return {
            workspaceId,
            sessionId: runtimeSessionId,
            runtimeSessionId,
            isModelSession: false,
            capabilityScope,
        };
    }

    const userSession = await seam.readSession({ workspaceId, identity: { name: "user" } });
    if (userSession !== null) {
        return {
            workspaceId,
            sessionId: userSession.id,
            runtimeSessionId,
            isModelSession: userSession.origin === "model",
            capabilityScope,
        };
    }
    const sessions = await seam.listSessions(workspaceId, { archived: false });
    const firstModelSession = sessions.find((s) => s.origin === "model");
    if (firstModelSession !== undefined) {
        return {
            workspaceId,
            sessionId: firstModelSession.id,
            runtimeSessionId,
            isModelSession: true,
            capabilityScope,
        };
    }
    if (!allowAutoCreate) {
        return {
            workspaceId,
            sessionId: runtimeSessionId,
            runtimeSessionId,
            isModelSession: false,
            capabilityScope,
        };
    }
    const created = await seam.createSession({ workspaceId, name: "user" });
    return {
        workspaceId,
        sessionId: created.sessionId,
        runtimeSessionId,
        isModelSession: true,
        capabilityScope,
    };
};
