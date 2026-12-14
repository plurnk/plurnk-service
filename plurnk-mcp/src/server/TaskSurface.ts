// {§mcp-http-server} {§mcp-tasks} — Durable `io.modelcontextprotocol/tasks` ServerExtension for `/mcp` `send`.

import type { AsyncLocalStorage } from "node:async_hooks";
import {
    ProtocolError,
    ProtocolErrorCode,
    fromJsonSchema,
    type JSONRPCRequest,
    type JsonSchemaType,
    type Result,
    type ServerContext,
    type ServerExtension,
} from "@modelcontextprotocol/server";
import {
    Validator,
    isRecord,
    isSessionCapabilitySubset,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import { MCP_TASKS_EXTENSION_ID } from "../protocol.ts";
import type { McpCallerClaims, McpRequestContext, McpRouteTarget } from "./EventBus.ts";
import { buildSendToolSchema, plurnkJsonSchemaValidator } from "./ToolCatalog.ts";
import {
    decodeMcpTaskId,
    encodeMcpTaskId,
    evaluateDelegationSnapshot,
    prepareMcpSend,
    type DelegationCoordinator,
    type EncodedMcpTaskPayload,
} from "./ToolDispatch.ts";

const TASK_ID_PARAMS_SCHEMA: JsonSchemaType = {
    type: "object",
    additionalProperties: true,
    required: ["taskId"],
    properties: {
        taskId: { type: "string", minLength: 1 },
    },
};

const clientSupportsTasks = (request: JSONRPCRequest, ctx: ServerContext): boolean => {
    const envelope: unknown = ctx.mcpReq.envelope;
    const envelopeCaps = isRecord(envelope) ? envelope["io.modelcontextprotocol/clientCapabilities"] : undefined;
    if (isRecord(envelopeCaps) && isRecord(envelopeCaps.extensions)) {
        if (isRecord(envelopeCaps.extensions[MCP_TASKS_EXTENSION_ID])) {
            return true;
        }
    }
    const rawParams = request.params;
    if (isRecord(rawParams) && isRecord(rawParams._meta)) {
        const metaCaps = rawParams._meta["io.modelcontextprotocol/clientCapabilities"];
        if (isRecord(metaCaps) && isRecord(metaCaps.extensions)) {
            return isRecord(metaCaps.extensions[MCP_TASKS_EXTENSION_ID]);
        }
    }
    return false;
};

const authorizeDecodedTask = async (args: {
    readonly seam: ApplicationPort;
    readonly requestContext: AsyncLocalStorage<McpRequestContext>;
    readonly target: McpRouteTarget;
    readonly fallbackClaims: McpCallerClaims;
    readonly taskId: string;
}): Promise<{
    readonly decoded: EncodedMcpTaskPayload;
    readonly sessionName: string;
}> => {
    const { seam, requestContext, target, fallbackClaims, taskId } = args;
    if (!target.hasSessionAccess) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            "Task access requires session capability scope.",
            { taskId, status: 403 },
        );
    }
    const decoded = decodeMcpTaskId(taskId);
    if (decoded === null || target.workspaceId === null || decoded.w !== target.workspaceId) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Task '${taskId}' not found.`,
            { taskId, status: 404 },
        );
    }
    if (
        target.isPinnedSession &&
        ((target.sessionId !== null && decoded.s !== target.sessionId) ||
            (target.pinnedSessionName !== undefined && decoded.sn !== target.pinnedSessionName))
    ) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Task '${taskId}' not found.`,
            { taskId, status: 404 },
        );
    }

    const reqStore = requestContext.getStore();
    const verifiedSubject = reqStore?.subject ?? fallbackClaims.subject ?? "";
    const capabilityScope =
        reqStore?.capabilityScope ?? fallbackClaims.capabilityScope ?? target.capabilityScope;

    if (
        seam.credentials.face() !== null &&
        decoded.o !== verifiedSubject &&
        !target.isFullWorkspaceAuthority
    ) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Task '${taskId}' not found.`,
            { taskId, status: 404 },
        );
    }

    const session = await seam.readSession({
        workspaceId: decoded.w,
        identity: { id: decoded.s },
    });
    if (session === null || session.origin !== "model" || session.name !== decoded.sn) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Task '${taskId}' not found.`,
            { taskId, status: 404 },
        );
    }
    if (!isSessionCapabilitySubset(session.capabilityScope ?? null, capabilityScope)) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Task '${taskId}' is outside the caller's capability scope.`,
            { taskId, status: 403 },
        );
    }

    // Verify durable SQLite provenance so forged message addresses are rejected.
    const [messages, loops] = await Promise.all([
        seam.readMessages({ workspaceId: decoded.w, sessionId: decoded.s }),
        seam.listSessionLoops({ workspaceId: decoded.w, sessionId: decoded.s }),
    ]);
    const hasDurableMessage =
        messages.some((m) => m.direction === "inbound" && m.source === decoded.m) ||
        loops.some((l) => l.id === decoded.l && l.promptSource === decoded.m);
    if (!hasDurableMessage) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Task '${taskId}' not found.`,
            { taskId, status: 404 },
        );
    }

    return { decoded, sessionName: session.name };
};

export const createTasksExtension = (args: {
    readonly seam: ApplicationPort;
    readonly delegations: DelegationCoordinator;
    readonly requestContext: AsyncLocalStorage<McpRequestContext>;
    readonly getTarget: () => McpRouteTarget;
    readonly fallbackClaims: McpCallerClaims;
    readonly pollIntervalMs: number;
    readonly onTargetMaterialized?: (next: McpRouteTarget) => void;
}): ServerExtension => {
    const {
        seam,
        delegations,
        requestContext,
        getTarget,
        fallbackClaims,
        pollIntervalMs,
        onTargetMaterialized,
    } = args;

    const taskIdParamsValidator = fromJsonSchema<{ readonly taskId: string }>(
        TASK_ID_PARAMS_SCHEMA,
        plurnkJsonSchemaValidator,
    );

    return {
        id: MCP_TASKS_EXTENSION_ID,
        setup(extCtx): void {
            extCtx.capability({});

            extCtx.use("tools/call", async (request, ctx, next): Promise<Result> => {
                if (!clientSupportsTasks(request, ctx)) {
                    return next(request, ctx);
                }
                const target = getTarget();
                if (!target.hasSessionAccess) {
                    return next(request, ctx);
                }
                const rawParams = request.params;
                const toolName = isRecord(rawParams) && typeof rawParams.name === "string" ? rawParams.name : "";
                if (toolName !== "send") {
                    return next(request, ctx);
                }
                const rawArgs = isRecord(rawParams) ? (rawParams.arguments ?? {}) : {};
                if (isRecord(rawArgs) && rawArgs.reply === false) {
                    return next(request, ctx);
                }

                const reqStore = requestContext.getStore();
                const allowDelegatedActor =
                    seam.credentials.face() !== null &&
                    ((reqStore?.canDelegateActor ?? fallbackClaims.canDelegateActor) === true);
                const sendSchema = buildSendToolSchema({
                    isPinnedSession: target.isPinnedSession,
                    allowDelegatedActor,
                });
                const schemaCheck = Validator.validateJsonSchemaInstance(sendSchema, rawArgs);
                if (!schemaCheck.valid) {
                    return next(request, ctx);
                }

                const prepared = await prepareMcpSend({
                    seam,
                    requestContext,
                    target,
                    fallbackClaims,
                    toolName: "send",
                    rawArgs,
                    rawMeta: isRecord(rawParams) && isRecord(rawParams._meta) ? rawParams._meta : ctx.mcpReq._meta,
                    onTargetMaterialized,
                });
                if (prepared.kind !== "running") {
                    return prepared.result;
                }

                const taskId = encodeMcpTaskId(prepared.delegation);
                const createdIso = new Date(prepared.delegation.createdAtMs).toISOString();
                return {
                    resultType: "task",
                    taskId,
                    status: "working",
                    createdAt: createdIso,
                    lastUpdatedAt: createdIso,
                    ttlMs: null,
                    pollIntervalMs,
                };
            });

            extCtx.setRequestHandler(
                "tasks/get",
                { params: taskIdParamsValidator },
                async (params): Promise<Result> => {
                    const target = getTarget();
                    const { decoded, sessionName } = await authorizeDecodedTask({
                        seam,
                        requestContext,
                        target,
                        fallbackClaims,
                        taskId: params.taskId,
                    });

                    const detached = delegations.readDetachedTask(params.taskId);
                    if (detached !== undefined) {
                        return {
                            resultType: "complete",
                            taskId: params.taskId,
                            status: "cancelled",
                            statusMessage: detached.message,
                            createdAt: new Date(decoded.t).toISOString(),
                            lastUpdatedAt: detached.cancelledAt,
                            ttlMs: null,
                        };
                    }

                    const snap = await evaluateDelegationSnapshot(seam, {
                        workspaceId: decoded.w,
                        sessionId: decoded.s,
                        sessionName,
                        isPinnedSession: decoded.p === 1,
                        initialLoopId: decoded.l,
                        keyPath: decoded.k,
                        messageAddress: decoded.m,
                        createdAtMs: decoded.t,
                    });

                    if (snap.state === "completed") {
                        return {
                            resultType: "complete",
                            taskId: params.taskId,
                            status: "completed",
                            createdAt: snap.createdAt,
                            lastUpdatedAt: snap.lastUpdatedAt,
                            ttlMs: null,
                            result: snap.result,
                        };
                    }
                    if (snap.state === "cancelled") {
                        return {
                            resultType: "complete",
                            taskId: params.taskId,
                            status: "cancelled",
                            statusMessage: snap.statusMessage,
                            createdAt: snap.createdAt,
                            lastUpdatedAt: snap.lastUpdatedAt,
                            ttlMs: null,
                        };
                    }
                    return {
                        resultType: "complete",
                        taskId: params.taskId,
                        status: "working",
                        createdAt: snap.createdAt,
                        lastUpdatedAt: snap.lastUpdatedAt,
                        ttlMs: null,
                        pollIntervalMs,
                    };
                },
            );

            extCtx.setRequestHandler(
                "tasks/cancel",
                { params: taskIdParamsValidator },
                async (params): Promise<Result> => {
                    const target = getTarget();
                    const { decoded, sessionName } = await authorizeDecodedTask({
                        seam,
                        requestContext,
                        target,
                        fallbackClaims,
                        taskId: params.taskId,
                    });

                    const existingDetached = delegations.readDetachedTask(params.taskId);
                    if (existingDetached !== undefined) {
                        return {
                            resultType: "complete",
                            taskId: params.taskId,
                            status: "cancelled",
                            statusMessage: existingDetached.message,
                            createdAt: new Date(decoded.t).toISOString(),
                            lastUpdatedAt: existingDetached.cancelledAt,
                            ttlMs: null,
                        };
                    }

                    const snap = await evaluateDelegationSnapshot(seam, {
                        workspaceId: decoded.w,
                        sessionId: decoded.s,
                        sessionName,
                        isPinnedSession: decoded.p === 1,
                        initialLoopId: decoded.l,
                        keyPath: decoded.k,
                        messageAddress: decoded.m,
                        createdAtMs: decoded.t,
                    });

                    if (snap.state === "completed") {
                        return {
                            resultType: "complete",
                            taskId: params.taskId,
                            status: "completed",
                            createdAt: snap.createdAt,
                            lastUpdatedAt: snap.lastUpdatedAt,
                            ttlMs: null,
                            result: snap.result,
                        };
                    }
                    if (snap.state === "cancelled") {
                        return {
                            resultType: "complete",
                            taskId: params.taskId,
                            status: "cancelled",
                            statusMessage: snap.statusMessage,
                            createdAt: snap.createdAt,
                            lastUpdatedAt: snap.lastUpdatedAt,
                            ttlMs: null,
                        };
                    }

                    const callerOpenedActiveLoop =
                        snap.activeLoop.promptSource === decoded.m ||
                        (decoded.own === 1 && snap.activeLoop.id === decoded.l);

                    if (target.isFullWorkspaceAuthority || callerOpenedActiveLoop) {
                        await seam.cancelSession({
                            workspaceId: decoded.w,
                            sessionId: decoded.s,
                            reason: "mcp_client_cancelled",
                        });
                        const nowIso = new Date().toISOString();
                        return {
                            resultType: "complete",
                            taskId: params.taskId,
                            status: "cancelled",
                            statusMessage: "Session loop cancelled by MCP client.",
                            createdAt: snap.createdAt,
                            lastUpdatedAt: nowIso,
                            ttlMs: null,
                        };
                    }

                    const detached = delegations.markDetachedTask(
                        params.taskId,
                        "Detached from shared session loop without cancelling active peer loop.",
                    );
                    return {
                        resultType: "complete",
                        taskId: params.taskId,
                        status: "cancelled",
                        statusMessage: detached.message,
                        createdAt: snap.createdAt,
                        lastUpdatedAt: detached.cancelledAt,
                        ttlMs: null,
                    };
                },
            );
        },
    };
};
