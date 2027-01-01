// {§acp-plurnk-metadata} {§acp-status-descendants}
// ACP v2 projection for `reasoning/event`, `xyz.plurnk.notice.event`, `loop/packet`, and `xyz.plurnk.loop.terminated`.

import type {
    CumulativeUsage,
    ModelUsage,
    SessionUpdate,
    Usage,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    isRecord,
    type ApplicationLoopPacket,
    type Notice,
    type ReasoningEventNotification,
    type TerminatedNotification,
} from "@plurnk/plurnk-contracts";
import type { PlanTracker, TrackedSessionUpdate } from "./PlanTracker.ts";
import type { StreamCorrelationTracker } from "./StreamTracker.ts";

const toAcpUsage = (providerUsage: unknown): Usage | null => {
    if (!isRecord(providerUsage)) return null;
    const inputTokens =
        typeof providerUsage.inputTokens === "number" ? providerUsage.inputTokens : undefined;
    const outputTokens =
        typeof providerUsage.outputTokens === "number" ? providerUsage.outputTokens : undefined;
    const totalTokens =
        inputTokens !== undefined && outputTokens !== undefined
            ? inputTokens + outputTokens
            : typeof providerUsage.totalTokens === "number"
              ? providerUsage.totalTokens
              : undefined;
    if (totalTokens === undefined) return null;
    const outputDetails = isRecord(providerUsage.outputTokenDetails) ? providerUsage.outputTokenDetails : null;
    const inputDetails = isRecord(providerUsage.inputTokenDetails) ? providerUsage.inputTokenDetails : null;
    const reasoningTokens =
        outputDetails !== null && typeof outputDetails.reasoningTokens === "number"
            ? outputDetails.reasoningTokens
            : null;
    const cacheReadTokens =
        inputDetails !== null && typeof inputDetails.cacheReadTokens === "number"
            ? inputDetails.cacheReadTokens
            : null;
    const cacheWriteTokens =
        inputDetails !== null && typeof inputDetails.cacheWriteTokens === "number"
            ? inputDetails.cacheWriteTokens
            : null;
    return {
        totalTokens,
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(reasoningTokens === null ? {} : { thoughtTokens: reasoningTokens }),
        ...(cacheReadTokens === null ? {} : { cachedReadTokens: cacheReadTokens }),
        ...(cacheWriteTokens === null ? {} : { cachedWriteTokens: cacheWriteTokens }),
    };
};

export const toAcpCost = (
    spend: unknown,
): { readonly amount: number; readonly currency: string } | undefined => {
    if (!isRecord(spend)) return undefined;
    const costUsd =
        typeof spend.costUsd === "string"
            ? spend.costUsd
            : typeof spend.knownCostUsd === "string"
              ? spend.knownCostUsd
              : null;
    return costUsd !== null && Number.isFinite(Number(costUsd))
        ? { amount: Number(costUsd), currency: "USD" }
        : undefined;
};

const sumOptionalTokenField = (
    usages: readonly Record<string, unknown>[],
    pick: (u: Record<string, unknown>) => number | undefined,
): number | undefined => {
    const known = usages.map(pick).filter((v): v is number => typeof v === "number");
    if (known.length === 0) return undefined;
    return known.reduce((a, b) => a + b, 0);
};

export const toAcpCumulativeUsage = (spend: unknown): CumulativeUsage | null => {
    if (!isRecord(spend)) return null;
    const base = toAcpUsage(spend.usage ?? spend.knownUsage);
    if (base === null) return null;
    const rawRequests = Array.isArray(spend.requests) ? spend.requests : [];
    const byModel = new Map<string, Record<string, unknown>[]>();
    for (const req of rawRequests) {
        if (!isRecord(req) || typeof req.model !== "string" || req.model.length === 0 || !isRecord(req.usage)) {
            continue;
        }
        const bucket = byModel.get(req.model);
        if (bucket !== undefined) {
            bucket.push(req.usage);
        } else {
            byModel.set(req.model, [req.usage]);
        }
    }
    const models: ModelUsage[] = [];
    for (const [model, usages] of byModel.entries()) {
        const inputTokens = sumOptionalTokenField(usages, (u) =>
            typeof u.inputTokens === "number" ? u.inputTokens : undefined,
        );
        const outputTokens = sumOptionalTokenField(usages, (u) =>
            typeof u.outputTokens === "number" ? u.outputTokens : undefined,
        );
        const totalTokens =
            inputTokens !== undefined && outputTokens !== undefined
                ? inputTokens + outputTokens
                : sumOptionalTokenField(usages, (u) =>
                      typeof u.totalTokens === "number" ? u.totalTokens : undefined,
                  );
        if (totalTokens === undefined) continue;
        const thoughtTokens = sumOptionalTokenField(usages, (u) => {
            const d = isRecord(u.outputTokenDetails) ? u.outputTokenDetails : null;
            return d !== null && typeof d.reasoningTokens === "number" ? d.reasoningTokens : undefined;
        });
        const cachedReadTokens = sumOptionalTokenField(usages, (u) => {
            const d = isRecord(u.inputTokenDetails) ? u.inputTokenDetails : null;
            return d !== null && typeof d.cacheReadTokens === "number" ? d.cacheReadTokens : undefined;
        });
        const cachedWriteTokens = sumOptionalTokenField(usages, (u) => {
            const d = isRecord(u.inputTokenDetails) ? u.inputTokenDetails : null;
            return d !== null && typeof d.cacheWriteTokens === "number" ? d.cacheWriteTokens : undefined;
        });
        models.push({
            model,
            usage: {
                totalTokens,
                ...(inputTokens !== undefined ? { inputTokens } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
                ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
                ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
                ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
            },
        });
    }
    return {
        ...base,
        ...(models.length > 0 ? { models } : {}),
    };
};

export const translateReasoningUpdates = (args: {
    readonly acpSessionId: string;
    readonly workspaceId: number;
    readonly sessionId: number;
    readonly sessionName: string;
    readonly origin: string | undefined;
    readonly reasoningMode: "inline" | "link";
    readonly event: ReasoningEventNotification;
    readonly streams: StreamCorrelationTracker;
}): TrackedSessionUpdate[] => {
    const { acpSessionId, workspaceId, sessionId, sessionName, origin, reasoningMode, event, streams } = args;
    if (event.sessionId !== sessionId) return [];
    const turnKey = `${event.sessionId}:${event.turnId}`;
    const messageId = `model-call-${event.modelCallId}/request-${event.requestSequence}/reasoning`;
    const turnCoordinate = `${event.loopSeq}/${event.turnSeq}`;
    const reasoningResourceName = `reasoning://${sessionName}/${turnCoordinate}`;
    const reasoningUrl =
        origin !== undefined
            ? `${origin}/acp/${workspaceId}/${sessionId}/entry?target=${encodeURIComponent(reasoningResourceName)}`
            : undefined;
    if (event.phase === "end") {
        if (reasoningMode === "link" && reasoningUrl !== undefined && streams.hasStreamedReasoning(turnKey)) {
            return [{
                sessionId: acpSessionId,
                update: {
                    sessionUpdate: "agent_thought_chunk",
                    messageId,
                    content: {
                        type: "resource_link",
                        name: reasoningResourceName,
                        uri: reasoningUrl,
                        mimeType: "text/plain",
                    },
                    _meta: {
                        plurnk: {
                            sessionId: event.sessionId,
                            sessionName,
                            loopId: event.loopId,
                            loopSeq: event.loopSeq,
                            turnId: event.turnId,
                            turnSeq: event.turnSeq,
                            coordinate: turnCoordinate,
                            body: { url: reasoningUrl, mimeType: "text/plain" },
                        },
                    },
                },
            }];
        }
        return [];
    }
    if (event.phase !== "content" || event.delta.length === 0) return [];
    streams.rememberReasoningTurn(turnKey);
    return [{
        sessionId: acpSessionId,
        update: {
            sessionUpdate: "agent_thought_chunk",
            messageId,
            content: { type: "text", text: event.delta },
            _meta: {
                plurnk: {
                    sessionId: event.sessionId,
                    sessionName,
                    loopId: event.loopId,
                    loopSeq: event.loopSeq,
                    turnId: event.turnId,
                    turnSeq: event.turnSeq,
                    coordinate: turnCoordinate,
                    ...(reasoningUrl !== undefined ? { body: { url: reasoningUrl, mimeType: "text/plain" } } : {}),
                },
            },
        },
    }];
};

export const translateNoticeUpdates = (
    acpSessionId: string,
    notice: Notice,
    streams: StreamCorrelationTracker,
): TrackedSessionUpdate[] => {
    if (notice.source === "engine:emission") {
        return [];
    }
    if (
        (notice.source === "engine:turn" &&
            (notice.kind === "turn_queued" ||
                notice.kind === "turn_awaiting_model" ||
                notice.kind === "turn_generated" ||
                notice.kind === "results_pending")) ||
        (notice.source === "engine:lifecycle" && notice.kind === "loop_status")
    ) {
        const updates: TrackedSessionUpdate[] = [];
        let emittedTokenUsage = false;
        if (notice.source === "engine:turn" && notice.kind === "turn_generated" && "accounting" in notice && isRecord(notice.accounting)) {
            const acc = notice.accounting;
            if (Array.isArray(acc.calls) && acc.calls.length > 0) {
                for (const call of acc.calls) {
                    if (!isRecord(call) || !isRecord(call.usage)) continue;
                    const callUsage = toAcpUsage(call.usage);
                    if (callUsage === null) continue;
                    emittedTokenUsage = true;
                    updates.push({
                        sessionId: acpSessionId,
                        update: {
                            sessionUpdate: "token_usage",
                            usage: callUsage,
                            ...(typeof call.model === "string" && call.model.length > 0 ? { model: call.model } : {}),
                        },
                    });
                }
            } else {
                const inputTokens =
                    typeof acc.inputTokens === "number"
                        ? acc.inputTokens
                        : typeof acc.knownInputTokens === "number"
                          ? acc.knownInputTokens
                          : undefined;
                const outputTokens =
                    typeof acc.outputTokens === "number"
                        ? acc.outputTokens
                        : typeof acc.knownOutputTokens === "number"
                          ? acc.knownOutputTokens
                          : undefined;
                if (inputTokens !== undefined || outputTokens !== undefined) {
                    const totalTokens = (inputTokens ?? 0) + (outputTokens ?? 0);
                    const thoughtTokens =
                        typeof acc.reasoningTokens === "number"
                            ? acc.reasoningTokens
                            : typeof acc.knownReasoningTokens === "number"
                              ? acc.knownReasoningTokens
                              : undefined;
                    const cachedReadTokens =
                        typeof acc.cacheReadTokens === "number"
                            ? acc.cacheReadTokens
                            : typeof acc.knownCacheReadTokens === "number"
                              ? acc.knownCacheReadTokens
                              : undefined;
                    const cachedWriteTokens =
                        typeof acc.cacheWriteTokens === "number"
                            ? acc.cacheWriteTokens
                            : typeof acc.knownCacheWriteTokens === "number"
                              ? acc.knownCacheWriteTokens
                              : undefined;
                    emittedTokenUsage = true;
                    updates.push({
                        sessionId: acpSessionId,
                        update: {
                            sessionUpdate: "token_usage",
                            usage: {
                                totalTokens,
                                ...(inputTokens !== undefined ? { inputTokens } : {}),
                                ...(outputTokens !== undefined ? { outputTokens } : {}),
                                ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
                                ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
                                ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
                            },
                            ...(typeof acc.model === "string" && acc.model.length > 0 ? { model: acc.model } : {}),
                        },
                    });
                }
            }
        }
        updates.push({
            sessionId: acpSessionId,
            update: {
                sessionUpdate: "_plurnk_telemetry",
                _meta: {
                    plurnk: {
                        notice,
                        ...(emittedTokenUsage ? { tokenUsageEmitted: true } : {}),
                        ...(notice.kind === "loop_status" && "status" in notice && notice.status === 202
                            ? {
                                  status: {
                                      lifecycle: "parked",
                                      loopId: notice.loopId,
                                      loopSeq: notice.loopSeq,
                                      packetCount: notice.packetCount,
                                      waitUntil:
                                          "waitUntil" in notice && typeof notice.waitUntil === "number"
                                              ? notice.waitUntil
                                              : null,
                                  },
                              }
                            : {}),
                    },
                },
            },
        });
        return updates;
    }
    if (
        notice.kind === "search_progress" ||
        (typeof notice.source === "string" &&
            notice.source.startsWith("exec:") &&
            "percent" in notice &&
            typeof notice.percent === "number")
    ) {
        return [{
            sessionId: acpSessionId,
            update: {
                sessionUpdate: "_plurnk_telemetry",
                _meta: { plurnk: { notice } },
            },
        }];
    }
    if (notice.source === "engine:configuration") {
        if (!streams.rememberConfigurationNotice(JSON.stringify(notice))) return [];
    }
    if (typeof notice.message !== "string" || notice.message.trim().length === 0) {
        return [];
    }
    const severity = notice.level === "error" ? "error" : notice.level === "warn" ? "warning" : "info";
    return [{
        sessionId: acpSessionId,
        update: {
            sessionUpdate: "notice",
            severity,
            title: `${notice.source}:${notice.kind}`,
            description: notice.message,
            _meta: { plurnk: { notice } },
        },
    }];
};

export const translatePacketUpdates = (args: {
    readonly acpSessionId: string;
    readonly sessionId: number;
    readonly sessionName: string;
    readonly event: ApplicationLoopPacket;
    readonly spend?: unknown;
    readonly plan: PlanTracker;
}): TrackedSessionUpdate[] => {
    const { acpSessionId, sessionId, sessionName, event, spend, plan } = args;
    if (event.sessionId !== sessionId) return [];
    const curationWeight = event.gauge.curationWeight ?? 0;
    const curationBudget = event.gauge.curationBudget ?? 0;
    const contextTokens = event.gauge.contextTokens ?? null;
    const contextCapacity = event.gauge.contextCapacity ?? null;
    const cost = toAcpCost(spend);
    const cumulativeUsage = toAcpCumulativeUsage(spend);
    const updates: TrackedSessionUpdate[] = [];
    const pruned = plan.pruneForLoop(event.loopSeq, {
        sessionId: event.sessionId,
        sessionName,
        loopId: event.loopId,
        loopSeq: event.loopSeq,
    });
    if (pruned !== null) updates.push(pruned);
    updates.push({
        sessionId: acpSessionId,
        update: {
            sessionUpdate: "usage_update",
            used: contextTokens ?? curationWeight,
            size: contextCapacity ?? curationBudget,
            ...(cost !== undefined ? { cost } : {}),
            ...(cumulativeUsage !== null ? { cumulativeUsage } : {}),
            _meta: {
                plurnk: {
                    budget: {
                        curationWeight,
                        curationBudget,
                        contextTokens,
                        contextCapacity,
                    },
                    status: {
                        loopId: event.loopId,
                        loopSeq: event.loopSeq,
                        packetCount: event.packetCount,
                        ...(spend !== undefined ? { spend } : {}),
                    },
                },
            },
        },
    });
    return updates;
};

export const translateTerminatedUpdates = (args: {
    readonly acpSessionId: string;
    readonly sessionId: number;
    readonly sessionName: string;
    readonly event: TerminatedNotification;
    readonly spend?: unknown;
    readonly inbox?: unknown;
    readonly openMessages?: unknown;
    readonly streams: StreamCorrelationTracker;
    readonly plan: PlanTracker;
}): TrackedSessionUpdate[] => {
    const { acpSessionId, sessionId, sessionName, event, spend, inbox, openMessages, streams, plan } = args;
    if (event.sessionId !== sessionId) return [];
    const usageObj = event.usage;
    const accounting = usageObj?.accounting;
    const cost = toAcpCost(spend) ?? toAcpCost(accounting);
    const cumulativeUsage = toAcpCumulativeUsage(spend ?? accounting);

    const resultRec = event.result;
    const status = resultRec.status;
    const hitMaxTurns = event.hitMaxTurns;
    const turnCount = Array.isArray(event.turnIds) ? event.turnIds.length : undefined;
    const problem = resultRec.problem ?? null;
    const terminalMeta = {
        plurnk: {
            loopId: event.loopId,
            loopSeq: event.loopSeq,
            ...(spend !== undefined || inbox !== undefined || openMessages !== undefined
                ? {
                      status: {
                          ...(spend !== undefined ? { spend } : {}),
                          ...(inbox !== undefined ? { inbox } : {}),
                          ...(openMessages !== undefined ? { openMessages } : {}),
                      },
                  }
                : {}),
            terminal: {
                status,
                ...(turnCount !== undefined ? { turnCount } : {}),
                hitMaxTurns,
                usage: usageObj,
                result: resultRec,
                ...(problem !== null ? { problem } : {}),
            },
        },
    };

    const idleUpdate: SessionUpdate = hitMaxTurns || status === 429
        ? { sessionUpdate: "state_update", state: "idle", stopReason: "max_turn_requests", _meta: terminalMeta }
        : status === 499
            ? { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled", _meta: terminalMeta }
            : status >= 400
                ? { sessionUpdate: "state_update", state: "idle", stopReason: "refusal", _meta: terminalMeta }
                : { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", _meta: terminalMeta };

    const curationWeight = usageObj?.curationWeight ?? null;
    const curationBudget = usageObj?.curationBudget ?? null;
    const contextTokens = usageObj?.contextTokens ?? null;
    const contextCapacity = usageObj?.contextCapacity ?? null;
    const used = contextTokens ?? curationWeight;
    const size = contextCapacity ?? curationBudget;

    const updates: TrackedSessionUpdate[] = [];
    streams.clearReasoningTurns();
    const pruned = plan.pruneForLoop(event.loopSeq, {
        sessionId: event.sessionId,
        sessionName,
        loopId: event.loopId,
        loopSeq: event.loopSeq,
    });
    if (pruned !== null) updates.push(pruned);
    if (used !== null && size !== null && size > 0) {
        updates.push({
            sessionId: acpSessionId,
            update: {
                sessionUpdate: "usage_update",
                used,
                size,
                ...(cost === undefined ? {} : { cost }),
                ...(cumulativeUsage !== null ? { cumulativeUsage } : {}),
                _meta: {
                    plurnk: {
                        budget: {
                            curationWeight,
                            curationBudget,
                            contextTokens,
                            contextCapacity,
                        },
                    },
                },
            },
        });
    }
    updates.push({
        sessionId: acpSessionId,
        update: { ...idleUpdate },
    });
    return updates;
};
