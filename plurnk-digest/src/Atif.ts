// {§atif-trajectory-export} {§digest-evidence-reader}
// Pure zero-daemon Harbor ATIF-v1.7 (`harbor.models.trajectories.Trajectory`) projector
// over DigestEvidence, preserving pre-curation tool outputs across `log:///` `kill` curation
// and embedding delegated `work` / `fork` / `bare` subagent trajectories.

import { createRequire } from "node:module";
import { isExecutionOp, isPlurnkOp, isRecord } from "@plurnk/plurnk-contracts";
import { accounting, parseJson, renderStream, rowProblem } from "./DigestFormat.ts";
import type {
    ExecutionOutputRow,
    LogRow,
    LoopRow,
    ModelCallRow,
    ProviderRequestRow,
    SessionRow,
    TurnAttemptRow,
    TurnRow,
    WorkspaceRow,
} from "./digest-rows.ts";
import type { DigestEvidence } from "./evidence.ts";

export type AtifSchemaVersion = "ATIF-v1.7";

export interface AtifToolFunctionDefinition {
    readonly name: string;
    readonly description?: string;
    readonly parameters?: Readonly<Record<string, unknown>>;
}

export interface AtifToolDefinition {
    readonly type: "function";
    readonly function: AtifToolFunctionDefinition;
}

export interface AtifAgent {
    readonly name: string;
    readonly version: string;
    readonly model_name?: string;
    readonly tool_definitions?: readonly AtifToolDefinition[];
    readonly extra?: Readonly<Record<string, unknown>>;
}

export interface AtifToolCall {
    readonly tool_call_id: string;
    readonly function_name: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly extra?: Readonly<Record<string, unknown>>;
}

export interface AtifSubagentTrajectoryRef {
    readonly trajectory_id?: string;
    readonly session_id?: string;
    readonly trajectory_path?: string;
    readonly extra?: Readonly<Record<string, unknown>>;
}

export interface AtifObservationResult {
    readonly source_call_id?: string;
    readonly content?: string;
    readonly subagent_trajectory_ref?: readonly AtifSubagentTrajectoryRef[];
    readonly extra?: Readonly<Record<string, unknown>>;
}

export interface AtifObservation {
    readonly results: readonly AtifObservationResult[];
}

export interface AtifMetrics {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
    readonly cached_tokens?: number;
    readonly cost_usd?: number;
    readonly extra?: Readonly<Record<string, unknown>>;
}

export interface AtifStep {
    readonly step_id: number;
    readonly timestamp?: string;
    readonly source: "system" | "user" | "agent";
    readonly model_name?: string;
    readonly reasoning_effort?: string | number;
    readonly message: string;
    readonly reasoning_content?: string;
    readonly tool_calls?: readonly AtifToolCall[];
    readonly observation?: AtifObservation;
    readonly metrics?: AtifMetrics;
    readonly is_copied_context?: boolean;
    readonly llm_call_count?: number;
    readonly extra?: Readonly<Record<string, unknown>>;
}

export interface AtifFinalMetrics {
    readonly total_prompt_tokens?: number;
    readonly total_completion_tokens?: number;
    readonly total_cached_tokens?: number;
    readonly total_cost_usd?: number;
    readonly total_steps?: number;
    readonly extra?: Readonly<Record<string, unknown>>;
}

export interface AtifTrajectory {
    readonly schema_version: AtifSchemaVersion;
    readonly session_id?: string;
    readonly trajectory_id?: string;
    readonly agent: AtifAgent;
    readonly steps: readonly AtifStep[];
    readonly notes?: string;
    readonly final_metrics?: AtifFinalMetrics;
    readonly continued_trajectory_ref?: string;
    readonly extra?: Readonly<Record<string, unknown>>;
    readonly subagent_trajectories?: readonly AtifTrajectory[];
}

export interface AtifProjectOptions {
    readonly workspaceId?: number;
    readonly workspace?: string;
    readonly sessionId?: number;
    readonly session?: string;
    readonly agentVersion?: string;
}

export class AtifSelectionError extends Error {
    readonly code: "workspace-not-found" | "session-not-found" | "session-ambiguous";
    readonly status: 400 | 404;

    constructor(
        code: "workspace-not-found" | "session-not-found" | "session-ambiguous",
        status: 400 | 404,
        message: string,
    ) {
        super(message);
        this.name = "AtifSelectionError";
        this.code = code;
        this.status = status;
    }
}

const OPEN_LOOP_STATUSES = new Set([100, 102, 202]);
const OPEN_TURN_STATUSES = new Set([100]);

const normalizeIsoTimestamp = (raw: string | null | undefined): string | undefined => {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    const candidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/u.test(trimmed)
        ? `${trimmed.replace(" ", "T")}${/[Zz]|[+-]\d{2}:?\d{2}$/u.test(trimmed) ? "" : "Z"}`
        : trimmed;
    const parsed = Date.parse(candidate);
    if (Number.isNaN(parsed)) return undefined;
    return candidate;
};

const sanitizeJsonValue = (value: unknown, path = "$"): unknown => {
    if (value === null || typeof value === "string" || typeof value === "boolean") {
        return value;
    }
    if (typeof value === "number") {
        if (!Number.isFinite(value)) {
            throw new RangeError(`Non-finite number in ATIF export at ${path}: ${String(value)}`);
        }
        return value;
    }
    if (Array.isArray(value)) {
        return value.map((item, idx) => (item === undefined ? null : sanitizeJsonValue(item, `${path}[${idx}]`)));
    }
    if (isRecord(value)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) {
            if (v !== undefined) {
                out[k] = sanitizeJsonValue(v, `${path}.${k}`);
            }
        }
        return out;
    }
    if (typeof value === "bigint") {
        return value.toString();
    }
    return null;
};

const sanitizeRecord = (value: Readonly<Record<string, unknown>>): Record<string, unknown> => {
    const cleaned = sanitizeJsonValue(value, "$.record");
    return isRecord(cleaned) ? cleaned : {};
};

const isModelSession = (session: SessionRow): boolean =>
    session.origin !== undefined ? session.origin === "model" : session.name !== "_plurnk";

const isArrivalRow = (row: LogRow, attrs: Readonly<Record<string, unknown>>): boolean =>
    row.origin === "_plurnk" && row.op === "send" && attrs.kind === "message";

const isEmissionAnnouncementRow = (row: LogRow, attrs: Readonly<Record<string, unknown>>): boolean =>
    row.origin === "_plurnk" && row.op === "read" && (attrs.kind === "emission" || row.scheme === "ops" || row.scheme === "reasoning");

const parseFiniteUsd = (raw: string | null | undefined): number | undefined => {
    if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
    const num = Number(raw);
    return Number.isFinite(num) ? num : undefined;
};

const buildStepMetrics = (requests: readonly ProviderRequestRow[]): AtifMetrics | undefined => {
    const settled = requests.filter((req) => req.state === "settled");
    if (settled.length === 0) return undefined;

    let promptTokens = 0;
    let hasPrompt = false;
    let completionTokens = 0;
    let hasCompletion = false;
    let cachedTokens = 0;
    let hasCached = false;
    let reasoningTokens = 0;
    let hasReasoning = false;

    for (const req of settled) {
        if (typeof req.usage_input === "number" && Number.isFinite(req.usage_input)) {
            promptTokens += req.usage_input;
            hasPrompt = true;
        }
        if (typeof req.usage_output === "number" && Number.isFinite(req.usage_output)) {
            completionTokens += req.usage_output;
            hasCompletion = true;
        }
        if (typeof req.usage_input_cache_read === "number" && Number.isFinite(req.usage_input_cache_read)) {
            cachedTokens += req.usage_input_cache_read;
            hasCached = true;
        }
        if (typeof req.usage_output_reasoning === "number" && Number.isFinite(req.usage_output_reasoning)) {
            reasoningTokens += req.usage_output_reasoning;
            hasReasoning = true;
        }
    }

    const acct = accounting(settled);
    const costUsd = parseFiniteUsd(acct?.costUsd ?? acct?.knownCostUsd ?? null);
    const extra = hasReasoning ? { reasoning_tokens: reasoningTokens } : undefined;

    if (!hasPrompt && !hasCompletion && !hasCached && costUsd === undefined && extra === undefined) {
        return undefined;
    }
    return {
        ...(hasPrompt ? { prompt_tokens: promptTokens } : {}),
        ...(hasCompletion ? { completion_tokens: completionTokens } : {}),
        ...(hasCached ? { cached_tokens: cachedTokens } : {}),
        ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
        ...(extra !== undefined ? { extra } : {}),
    };
};

const fallbackBodyOf = (row: LogRow): string => {
    if (typeof row.body === "string") return row.body;
    const rx = parseJson(row.rx, null);
    if (isRecord(rx) && typeof rx.content === "string") return rx.content;
    if (row.op === "error" && isRecord(rx) && typeof rx.message === "string") return rx.message;
    const tx = parseJson(row.tx, null);
    if (isRecord(tx)) {
        if (typeof tx.body === "string") return tx.body;
        if (isRecord(tx.body) && typeof tx.body.raw === "string") return tx.body.raw;
    }
    if (typeof row.rx === "string" && row.mimetype_rx !== "application/json") return row.rx;
    return "";
};

const fallbackToolCallOf = (row: LogRow): {
    readonly server: string;
    readonly tool: string;
    readonly functionName: string;
    readonly arguments: Record<string, unknown>;
    readonly extra: Record<string, unknown>;
} => {
    if (row.toolCall != null) {
        return {
            server: row.toolCall.server,
            tool: row.toolCall.tool,
            functionName: `${row.toolCall.server}.${row.toolCall.tool}`,
            arguments: sanitizeRecord(row.toolCall.arguments),
            extra: {
                wire_tool: "mcp",
                server: row.toolCall.server,
                tool: row.toolCall.tool,
                ...(row.toolCall.aside.length > 0 ? { aside: row.toolCall.aside } : {}),
            },
        };
    }
    const tx = parseJson(row.tx, null);
    const txRec = isRecord(tx) ? tx : null;
    const aside = typeof txRec?.aside === "string" && txRec.aside.trim().length > 0 ? txRec.aside.trim() : undefined;
    if (row.op === "error") {
        return {
            server: "plurnk",
            tool: "error",
            functionName: "plurnk.error",
            arguments: row.target !== null ? { target: row.target } : {},
            extra: { wire_tool: "mcp", server: "plurnk", tool: "error" },
        };
    }
    if (isExecutionOp(row.op) && row.op !== "plurnk") {
        if (row.op === "sh" || row.op === "js" || row.op === "python3") {
            const bodyText = fallbackBodyOf(row);
            return {
                server: "plurnk",
                tool: row.op,
                functionName: `plurnk.${row.op}`,
                arguments: {
                    ...(row.target !== null ? { script: row.target } : {}),
                    ...(bodyText.length > 0 ? { text: bodyText } : {}),
                },
                extra: {
                    wire_tool: "mcp",
                    server: "plurnk",
                    tool: row.op,
                    ...(aside !== undefined ? { aside } : {}),
                },
            };
        }
        const toolName = row.pathname?.replace(/^\/+/u, "") || "call";
        const parsedArgs = typeof txRec?.body === "string" ? parseJson(txRec.body, null) : null;
        return {
            server: row.op,
            tool: toolName,
            functionName: `${row.op}.${toolName}`,
            arguments: isRecord(parsedArgs)
                ? sanitizeRecord(parsedArgs)
                : typeof txRec?.body === "string" && txRec.body.length > 0
                  ? { text: txRec.body }
                  : {},
            extra: {
                wire_tool: "mcp",
                server: row.op,
                tool: toolName,
                ...(aside !== undefined ? { aside } : {}),
            },
        };
    }
    const opName = row.op === "plurnk" ? (row.pathname?.replace(/^\/+/u, "") || "tool") : (row.op ?? "unknown");
    const bodyText = fallbackBodyOf(row);
    const args: Record<string, unknown> = {};
    if (row.target !== null) {
        args[opName === "work" || opName === "fork" || opName === "send" || opName === "done" || opName === "fail" ? "target" : "path"] = row.target;
    }
    if (bodyText.length > 0 && (opName === "edit" || opName === "note" || opName === "work" || opName === "fork" || opName === "bare" || opName === "send" || opName === "done" || opName === "fail")) {
        args.text = bodyText;
    }
    const resolvedTool = isPlurnkOp(opName) ? opName : opName;
    return {
        server: "plurnk",
        tool: resolvedTool,
        functionName: `plurnk.${resolvedTool}`,
        arguments: args,
        extra: {
            wire_tool: "mcp",
            server: "plurnk",
            tool: resolvedTool,
            ...(aside !== undefined ? { aside } : {}),
        },
    };
};

const NON_PARAMETER_SCHEMA_KEYS = new Set([
    "title",
    "description",
    "name",
    "outputSchema",
    "annotations",
    "execution",
    "icons",
    "_meta",
]);

const toOpenAiToolDefinition = (functionName: string, rawDoc: unknown): AtifToolDefinition | null => {
    if (!isRecord(rawDoc)) return null;
    if (rawDoc.type === "function" && isRecord(rawDoc.function)) {
        const desc =
            typeof rawDoc.function.description === "string" && rawDoc.function.description.trim().length > 0
                ? rawDoc.function.description.trim()
                : undefined;
        const params = isRecord(rawDoc.function.parameters)
            ? sanitizeRecord(rawDoc.function.parameters)
            : { type: "object", properties: {} };
        return {
            type: "function",
            function: {
                name: functionName,
                ...(desc !== undefined ? { description: desc } : {}),
                parameters: params,
            },
        };
    }
    const description =
        typeof rawDoc.description === "string" && rawDoc.description.trim().length > 0
            ? rawDoc.description.trim()
            : undefined;
    let parameters: Record<string, unknown>;
    if (isRecord(rawDoc.inputSchema)) {
        parameters = sanitizeRecord(rawDoc.inputSchema);
    } else if (isRecord(rawDoc.parameters)) {
        parameters = sanitizeRecord(rawDoc.parameters);
    } else {
        const schemaFields: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(rawDoc)) {
            if (!NON_PARAMETER_SCHEMA_KEYS.has(key)) {
                schemaFields[key] = value;
            }
        }
        parameters =
            Object.keys(schemaFields).length > 0
                ? sanitizeRecord(schemaFields)
                : { type: "object", properties: {} };
    }
    return {
        type: "function",
        function: {
            name: functionName,
            ...(description !== undefined ? { description } : {}),
            parameters,
        },
    };
};

const formatProposalMetadata = (
    decision: NonNullable<LogRow["proposalDecision"]>,
): Readonly<Record<string, unknown>> => ({
    decision: decision.decision,
    resolver: decision.resolver,
    decided_at: normalizeIsoTimestamp(decision.decided_at) ?? decision.decided_at,
    body_overridden: decision.body !== null,
    ...(decision.body !== null ? { body: decision.body } : {}),
    ...(decision.outcome !== null ? { outcome: decision.outcome } : {}),
});

const resolveBareReasoningEffort = (
    row: LogRow,
    loopEffort: string | null | undefined,
): string | number | undefined => {
    const argEffort = row.toolCall?.arguments.effort;
    if (typeof argEffort === "string" && argEffort.trim().length > 0) return argEffort.trim();
    if (typeof argEffort === "number" && Number.isFinite(argEffort)) return argEffort;
    const parsedAttrs = parseJson(row.attrs, {});
    if (isRecord(parsedAttrs)) {
        if (typeof parsedAttrs.effort === "string" && parsedAttrs.effort.trim().length > 0) {
            return parsedAttrs.effort.trim();
        }
        if (typeof parsedAttrs.effort === "number" && Number.isFinite(parsedAttrs.effort)) {
            return parsedAttrs.effort;
        }
    }
    return typeof loopEffort === "string" && loopEffort.length > 0 ? loopEffort : undefined;
};

const formatExecutionStreamContent = (outputs: readonly ExecutionOutputRow[]): string => {
    if (outputs.length === 0) return "";
    const byName = new Map<string, string>();
    for (const out of outputs) {
        if (out.content.length > 0) {
            byName.set(out.channel, out.content);
        }
    }
    const stdout = byName.get("stdout") ?? byName.get("body") ?? "";
    const stderr = byName.get("stderr") ?? "";
    if (stdout.length > 0 && stderr.length > 0) {
        return `${stdout}${stdout.endsWith("\n") ? "" : "\n"}[stderr]\n${stderr}`;
    }
    if (stdout.length > 0) return stdout;
    if (stderr.length > 0) return `[stderr]\n${stderr}`;
    return [...byName.entries()].map(([ch, text]) => `[${ch}]\n${text}`).join("\n");
};

const formatObservationContent = (
    row: LogRow,
    workspaceId: number,
    outputsByStream: ReadonlyMap<string, readonly ExecutionOutputRow[]>,
): string => {
    const body = fallbackBodyOf(row);
    const stream = renderStream(row);
    const streamContent =
        stream !== null ? formatExecutionStreamContent(outputsByStream.get(`${workspaceId}:${stream}`) ?? []) : "";

    if (row.status_rx >= 400) {
        let detail = `status ${row.status_rx}`;
        try {
            detail = `[${row.status_rx}] ${rowProblem(row).detail.trim()}`;
        } catch {
            const parsedRx = parseJson(row.rx, null);
            if (isRecord(parsedRx) && isRecord(parsedRx.problem) && typeof parsedRx.problem.detail === "string") {
                detail = `[${row.status_rx}] ${parsedRx.problem.detail.trim()}`;
            } else if (body.length > 0) {
                detail = `[${row.status_rx}] ${body}`;
            }
        }
        const extraBody = streamContent.length > 0 ? streamContent : body;
        if (extraBody.length > 0 && !detail.includes(extraBody)) {
            return `${detail}\n${extraBody}`;
        }
        return detail;
    }

    if (isExecutionOp(row.op)) {
        if (streamContent.length > 0) return streamContent;
        const rx = parseJson(row.rx, null);
        if (isRecord(rx) && typeof rx.content === "string" && rx.content.length > 0) return rx.content;
        return stream !== null ? `status ${row.status_rx} (${stream})` : `status ${row.status_rx}`;
    }

    if (row.op === "work" || row.op === "fork") {
        const attrs = parseJson(row.attrs, {});
        const spawned = isRecord(attrs) && typeof attrs.session === "string" ? `session://${attrs.session}` : row.target;
        return spawned ? `status ${row.status_rx} (${spawned})` : `status ${row.status_rx}`;
    }

    if (row.op === "edit" || row.op === "note" || row.op === "copy" || row.op === "move" || row.op === "kill" || row.op === "wait") {
        return row.target !== null ? `status ${row.status_rx} (${row.target})` : `status ${row.status_rx}`;
    }

    if (row.op === "send" || row.op === "done" || row.op === "fail") {
        const rx = parseJson(row.rx, null);
        const repliedTo = isRecord(rx) && Array.isArray(rx.repliedTo) ? rx.repliedTo.filter((x): x is string => typeof x === "string") : [];
        if (repliedTo.length > 0) {
            return `status ${row.status_rx} (repliedTo: ${repliedTo.join(", ")})`;
        }
        return row.target !== null ? `status ${row.status_rx} (${row.target})` : `status ${row.status_rx}`;
    }

    if (body.length > 0) return body;
    return row.target !== null ? `status ${row.status_rx} (${row.target})` : `status ${row.status_rx}`;
};

const isCallerReplyRow = (row: LogRow): boolean => {
    if (row.origin !== "model" || row.status_rx >= 400) return false;
    if (row.op === "done" || row.op === "fail") return true;
    if (row.op === "send") {
        return row.scheme === null || row.scheme === "message" || row.scheme === "acp";
    }
    return false;
};

const isSubstantiveAgentStep = (step: AtifStep): boolean => {
    if (step.source !== "agent") return false;
    if (step.tool_calls !== undefined && step.tool_calls.length > 0) return true;
    if (typeof step.reasoning_content === "string" && step.reasoning_content.trim().length > 0) return true;
    return step.message.trim().length > 0;
};

const digestPkg: unknown = createRequire(import.meta.url)("../package.json");
if (!isRecord(digestPkg) || typeof digestPkg.version !== "string" || digestPkg.version.length === 0) {
    throw new Error("@plurnk/plurnk-digest package.json is missing a valid version.");
}
const digestPackageVersion = digestPkg.version;

export default class Atif {
    static readonly SCHEMA_VERSION: AtifSchemaVersion = "ATIF-v1.7";

    static stringify(trajectory: AtifTrajectory): string {
        const validated = sanitizeJsonValue(trajectory, "$");
        return `${JSON.stringify(validated, null, 2)}\n`;
    }

    static project(evidence: DigestEvidence, options: AtifProjectOptions = {}): AtifTrajectory {
        const rows = evidence.rows();
        const agentVersion = options.agentVersion?.trim() || digestPackageVersion;

        let targetWorkspace: WorkspaceRow | undefined;
        if (options.workspaceId !== undefined) {
            targetWorkspace = rows.workspaces.find((w) => w.id === options.workspaceId);
            if (targetWorkspace === undefined) {
                throw new AtifSelectionError(
                    "workspace-not-found",
                    404,
                    `Workspace ${options.workspaceId} does not exist.`,
                );
            }
        } else if (options.workspace !== undefined && options.workspace.trim().length > 0) {
            const trimmed = options.workspace.trim();
            targetWorkspace =
                rows.workspaces.find((w) => w.name === trimmed)
                ?? (/^[1-9]\d*$/u.test(trimmed) ? rows.workspaces.find((w) => w.id === Number(trimmed)) : undefined);
            if (targetWorkspace === undefined) {
                throw new AtifSelectionError(
                    "workspace-not-found",
                    404,
                    `Workspace '${trimmed}' does not exist.`,
                );
            }
        }

        const modelSessions = rows.sessions
            .filter(isModelSession)
            .filter((s) => (targetWorkspace === undefined ? true : s.workspace_id === targetWorkspace.id));

        const loopsBySession = new Map<number, LoopRow[]>();
        for (const loop of rows.loops) {
            const list = loopsBySession.get(loop.session_id) ?? [];
            list.push(loop);
            loopsBySession.set(loop.session_id, list);
        }

        let rootSession: SessionRow | undefined;
        if (options.sessionId !== undefined) {
            rootSession = modelSessions.find((s) => s.id === options.sessionId);
            if (rootSession === undefined) {
                throw new AtifSelectionError(
                    "session-not-found",
                    404,
                    `Model session ${options.sessionId} does not exist in the selected scope.`,
                );
            }
        } else if (options.session !== undefined && options.session.trim().length > 0) {
            const wanted = options.session.trim();
            const matches = modelSessions.filter((s) => s.name === wanted);
            if (matches.length === 0) {
                throw new AtifSelectionError(
                    "session-not-found",
                    404,
                    `Session '${wanted}' does not exist in the selected scope.`,
                );
            }
            if (matches.length > 1) {
                throw new AtifSelectionError(
                    "session-ambiguous",
                    400,
                    `Session '${wanted}' exists in multiple workspaces; specify workspace to disambiguate.`,
                );
            }
            rootSession = matches[0];
        } else {
            if (modelSessions.length === 0) {
                throw new AtifSelectionError(
                    "session-not-found",
                    404,
                    "No model session exists in the selected scope.",
                );
            }
            const inScopeIds = new Set(modelSessions.map((s) => s.id));
            const roots = modelSessions.filter(
                (s) => s.parent_session_id == null || !inScopeIds.has(s.parent_session_id),
            );
            const candidates = roots.length > 0 ? roots : modelSessions;
            if (candidates.length === 1) {
                rootSession = candidates[0];
            } else {
                const withLoops = candidates.filter((s) => (loopsBySession.get(s.id)?.length ?? 0) > 0);
                if (withLoops.length === 1) {
                    rootSession = withLoops[0];
                } else if (withLoops.length === 0) {
                    if (targetWorkspace === undefined && new Set(candidates.map((s) => s.workspace_id)).size > 1) {
                        throw new AtifSelectionError(
                            "session-ambiguous",
                            400,
                            "Multiple workspaces contain model sessions; specify workspace or session.",
                        );
                    }
                    rootSession = candidates[0];
                } else {
                    const labels = withLoops.map((s) => s.name).join(", ");
                    throw new AtifSelectionError(
                        "session-ambiguous",
                        400,
                        `Multiple root sessions have loops in the selected scope (${labels}); pass session to select one.`,
                    );
                }
            }
        }

        // Build lookup indexes across the database snapshot.
        const workspacesById = new Map(rows.workspaces.map((w) => [w.id, w]));
        const childrenByParentSession = new Map<number, SessionRow[]>();
        for (const s of rows.sessions.filter(isModelSession)) {
            if (typeof s.parent_session_id === "number") {
                const list = childrenByParentSession.get(s.parent_session_id) ?? [];
                list.push(s);
                childrenByParentSession.set(s.parent_session_id, list);
            }
        }

        const turnsByLoop = new Map<number, TurnRow[]>();
        for (const turn of rows.turns) {
            const list = turnsByLoop.get(turn.loop_id) ?? [];
            list.push(turn);
            turnsByLoop.set(turn.loop_id, list);
        }

        const attemptsByTurn = new Map<number, TurnAttemptRow[]>();
        for (const attempt of rows.turnAttempts) {
            const list = attemptsByTurn.get(attempt.turn_id) ?? [];
            list.push(attempt);
            attemptsByTurn.set(attempt.turn_id, list);
        }

        const modelCallsById = new Map<number, ModelCallRow>(rows.modelCalls.map((mc) => [mc.id, mc]));

        const requestsByTurn = new Map<number, ProviderRequestRow[]>();
        const requestsByCallId = new Map<number, ProviderRequestRow[]>();
        for (const req of rows.providerRequests) {
            const byTurn = requestsByTurn.get(req.turn_id) ?? [];
            byTurn.push(req);
            requestsByTurn.set(req.turn_id, byTurn);

            const byCall = requestsByCallId.get(req.inference_call_id) ?? [];
            byCall.push(req);
            requestsByCallId.set(req.inference_call_id, byCall);
        }

        const logEntriesByTurn = new Map<number, LogRow[]>();
        for (const entry of rows.logEntries) {
            const list = logEntriesByTurn.get(entry.turn_id) ?? [];
            list.push(entry);
            logEntriesByTurn.set(entry.turn_id, list);
        }

        const outputsByStream = new Map<string, ExecutionOutputRow[]>();
        for (const out of rows.executionOutputs ?? []) {
            const key = `${out.workspace_id}:${out.stream}`;
            const list = outputsByStream.get(key) ?? [];
            list.push(out);
            outputsByStream.set(key, list);
        }

        const sessionsById = new Map(rows.sessions.map((s) => [s.id, s]));
        const mcpToolSchemas = new Map<string, unknown>();
        const ingestMcpJsonEntry = (workspaceId: number, pathname: string, rawContent: string): void => {
            if (!pathname.startsWith("/") || !pathname.endsWith(".json")) return;
            const parsed = parseJson(rawContent, null);
            if (!isRecord(parsed)) return;
            const toolMatch = /^\/([^/]+)\/([^/]+)\.json$/u.exec(pathname);
            if (toolMatch !== null) {
                const server = toolMatch[1];
                const rawSegment = toolMatch[2];
                let decodedTool = rawSegment;
                try {
                    decodedTool = decodeURIComponent(rawSegment);
                } catch {
                    decodedTool = rawSegment;
                }
                mcpToolSchemas.set(`${workspaceId}:${server}:${decodedTool}`, parsed);
                if (rawSegment !== decodedTool && !mcpToolSchemas.has(`${workspaceId}:${server}:${rawSegment}`)) {
                    mcpToolSchemas.set(`${workspaceId}:${server}:${rawSegment}`, parsed);
                }
                return;
            }
            const catalogMatch = /^\/([^/]+)\.json$/u.exec(pathname);
            if (catalogMatch !== null && Array.isArray(parsed.tools)) {
                const server = catalogMatch[1];
                for (const item of parsed.tools) {
                    if (isRecord(item) && typeof item.name === "string" && item.name.length > 0) {
                        const key = `${workspaceId}:${server}:${item.name}`;
                        if (!mcpToolSchemas.has(key)) {
                            mcpToolSchemas.set(key, item);
                        }
                    }
                }
            }
        };

        for (const entry of rows.logEntries) {
            if (entry.status_rx >= 400) continue;
            const wsId = sessionsById.get(entry.session_id)?.workspace_id;
            if (wsId === undefined) continue;
            let mcpPath: string | null = null;
            if (
                entry.scheme === "mcp"
                && (entry.hostname === null || entry.hostname === "")
                && typeof entry.pathname === "string"
                && entry.pathname.endsWith(".json")
            ) {
                mcpPath = entry.pathname;
            } else if (
                typeof entry.target === "string"
                && entry.target.startsWith("mcp:///")
                && entry.target.endsWith(".json")
            ) {
                mcpPath = entry.target.slice("mcp://".length);
            }
            if (mcpPath === null) continue;
            const content = fallbackBodyOf(entry);
            if (content.trim().length > 0) {
                ingestMcpJsonEntry(wsId, mcpPath, content);
            }
        }

        for (const ref of rows.referenceEntries ?? []) {
            if (ref.scheme === "mcp" && ref.pathname.endsWith(".json") && ref.content.trim().length > 0) {
                ingestMcpJsonEntry(ref.workspace_id, ref.pathname, ref.content);
            }
        }

        const visitedSessions = new Set<number>();

        const projectBareTrajectory = (
            row: LogRow,
            parentRunSessionId: string,
            fallbackModel: string | undefined,
            reasoningEffort: string | number | undefined,
        ): AtifTrajectory => {
            const trajectoryId = `bare-${row.id}`;
            const call = row.model_call_id !== null ? modelCallsById.get(row.model_call_id) : undefined;
            const bareRequests = row.model_call_id !== null ? (requestsByCallId.get(row.model_call_id) ?? []) : [];
            const bareModel = call?.model ?? bareRequests[0]?.model ?? fallbackModel;
            const tx = parseJson(row.tx, null);
            const promptText =
                row.toolCall !== null && row.toolCall !== undefined && typeof row.toolCall.arguments.text === "string"
                    ? row.toolCall.arguments.text
                    : isRecord(tx) && typeof tx.body === "string"
                      ? tx.body
                      : "";
            const rx = parseJson(row.rx, null);
            const responseText =
                isRecord(rx) && typeof rx.content === "string"
                    ? rx.content
                    : row.status_rx >= 400
                      ? formatObservationContent(row, 0, outputsByStream)
                      : fallbackBodyOf(row);
            const stepMetrics = buildStepMetrics(bareRequests);
            const unsettled =
                call?.state === "pending"
                || bareRequests.some((r) => r.state === "pending")
                || responseText.trim().length === 0;
            const tsStart = normalizeIsoTimestamp(call?.timestamp ?? row.at);
            const tsEnd = normalizeIsoTimestamp(call?.completed_at ?? row.at);

            const steps: AtifStep[] = [
                {
                    step_id: 1,
                    ...(tsStart !== undefined ? { timestamp: tsStart } : {}),
                    source: "user",
                    message: promptText,
                },
                {
                    step_id: 2,
                    ...(tsEnd !== undefined ? { timestamp: tsEnd } : {}),
                    source: "agent",
                    ...(bareModel !== undefined ? { model_name: bareModel } : {}),
                    ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
                    message: responseText,
                    ...(bareRequests.length > 0 ? { llm_call_count: bareRequests.length } : {}),
                    ...(stepMetrics !== undefined ? { metrics: stepMetrics } : {}),
                    extra: {
                        kind: "bare",
                        log_entry_id: row.id,
                        status: row.status_rx,
                    },
                },
            ];

            const bareMetricsExtra: Record<string, unknown> = {
                ...(stepMetrics?.prompt_tokens !== undefined ? { own_prompt_tokens: stepMetrics.prompt_tokens } : {}),
                ...(stepMetrics?.completion_tokens !== undefined
                    ? { own_completion_tokens: stepMetrics.completion_tokens }
                    : {}),
                ...(stepMetrics?.cached_tokens !== undefined ? { own_cached_tokens: stepMetrics.cached_tokens } : {}),
                ...(stepMetrics?.cost_usd !== undefined ? { own_cost_usd: stepMetrics.cost_usd } : {}),
            };
            const finalMetrics: AtifFinalMetrics = {
                ...(stepMetrics?.prompt_tokens !== undefined ? { total_prompt_tokens: stepMetrics.prompt_tokens } : {}),
                ...(stepMetrics?.completion_tokens !== undefined ? { total_completion_tokens: stepMetrics.completion_tokens } : {}),
                ...(stepMetrics?.cached_tokens !== undefined ? { total_cached_tokens: stepMetrics.cached_tokens } : {}),
                ...(stepMetrics?.cost_usd !== undefined ? { total_cost_usd: stepMetrics.cost_usd } : {}),
                total_steps: steps.length,
                ...(Object.keys(bareMetricsExtra).length > 0 ? { extra: bareMetricsExtra } : {}),
            };

            return {
                schema_version: Atif.SCHEMA_VERSION,
                session_id: parentRunSessionId,
                trajectory_id: trajectoryId,
                agent: {
                    name: "plurnk",
                    version: agentVersion,
                    ...(bareModel !== undefined ? { model_name: bareModel } : {}),
                    extra: { mode: "bare" },
                },
                steps,
                final_metrics: finalMetrics,
                extra: {
                    partial: unsettled,
                    kind: "bare",
                    log_entry_id: row.id,
                },
            };
        };

        const projectSessionTrajectory = (session: SessionRow, isSubagent: boolean): AtifTrajectory => {
            visitedSessions.add(session.id);
            const workspace = workspacesById.get(session.workspace_id);
            const runSessionId =
                session.provider_identity && session.provider_identity.length > 0
                    ? session.provider_identity
                    : `${session.workspace_id}#${session.name}`;
            const trajectoryId = `session-${session.id}-${session.name}`;

            const childSessions = (childrenByParentSession.get(session.id) ?? [])
                .filter((child) => !visitedSessions.has(child.id))
                .toSorted((a, b) => a.id - b.id);

            const childTrajectoryByName = new Map<string, AtifTrajectory>();
            const subagentTrajectories: AtifTrajectory[] = [];
            for (const child of childSessions) {
                const projectedChild = projectSessionTrajectory(child, true);
                childTrajectoryByName.set(child.name, projectedChild);
                subagentTrajectories.push(projectedChild);
            }

            const sessionLoops = (loopsBySession.get(session.id) ?? []).toSorted((a, b) => a.sequence - b.sequence);
            const rawSteps: Array<Omit<AtifStep, "step_id">> = [];
            const calledTools = new Map<
                string,
                { readonly server: string; readonly tool: string; readonly functionName: string }
            >();
            let defaultModelName: string | undefined;
            let hasUnsettledWork = false;

            for (const loop of sessionLoops) {
                if (OPEN_LOOP_STATUSES.has(loop.status) || loop.terminated_at === null) {
                    const loopTurnsCheck = turnsByLoop.get(loop.id) ?? [];
                    const isCopiedTerminalLoop =
                        loopTurnsCheck.length > 0
                        && loopTurnsCheck.every((t) =>
                            (logEntriesByTurn.get(t.id) ?? []).every((le) => le.inherited_history === 1),
                        )
                        && !OPEN_LOOP_STATUSES.has(loop.status);
                    if (!isCopiedTerminalLoop) {
                        hasUnsettledWork = true;
                    }
                }

                const loopTurns = (turnsByLoop.get(loop.id) ?? []).toSorted((a, b) => a.sequence - b.sequence);
                let sawPublishedArrivalInLoop = false;

                for (const turn of loopTurns) {
                    const turnEntries = (logEntriesByTurn.get(turn.id) ?? [])
                        .filter((le) => le.session_id === session.id)
                        .toSorted((a, b) => a.sequence - b.sequence);

                    const copiedTurn =
                        turnEntries.length > 0 && turnEntries.every((le) => le.inherited_history === 1);

                    if (!copiedTurn && (turn.completed_at === null || OPEN_TURN_STATUSES.has(turn.status))) {
                        hasUnsettledWork = true;
                    }
                    const turnRequests = requestsByTurn.get(turn.id) ?? [];
                    if (!copiedTurn && turnRequests.some((r) => r.state === "pending")) {
                        hasUnsettledWork = true;
                    }
                    const turnAttempts = attemptsByTurn.get(turn.id) ?? [];
                    if (!copiedTurn && turnAttempts.some((a) => a.state === "pending")) {
                        hasUnsettledWork = true;
                    }

                    // Partition turn entries around arrivals, pre-emission ambient rows, and turn operations.
                    const arrivalRows: LogRow[] = [];
                    const ambientPreRows: LogRow[] = [];
                    const actionRows: LogRow[] = [];
                    let sawEmissionMarker = false;

                    for (const row of turnEntries) {
                        const parsedAttrs = parseJson(row.attrs, {});
                        const attrs = isRecord(parsedAttrs) ? parsedAttrs : {};
                        if (isArrivalRow(row, attrs)) {
                            arrivalRows.push(row);
                            sawPublishedArrivalInLoop = true;
                            continue;
                        }
                        if (isEmissionAnnouncementRow(row, attrs)) {
                            sawEmissionMarker = true;
                            continue;
                        }
                        if (row.op === null) {
                            // Actionless `emissionAttempt` diagnostic row.
                            continue;
                        }
                        if (turn.kind === "inference") {
                            if (row.origin === "model") {
                                actionRows.push(row);
                            } else if (!sawEmissionMarker) {
                                ambientPreRows.push(row);
                            } else {
                                actionRows.push(row);
                            }
                        } else {
                            actionRows.push(row);
                        }
                    }

                    // 1. Emit arrival messages (`user` or `system` for `event: true`) that opened/entered this turn.
                    for (const arrival of arrivalRows) {
                        const parsedAttrs = parseJson(arrival.attrs, {});
                        const attrs = isRecord(parsedAttrs) ? parsedAttrs : {};
                        const isEvent = attrs.event === true;
                        const ts = normalizeIsoTimestamp(arrival.at ?? turn.timestamp ?? loop.claimed_at);
                        rawSteps.push({
                            ...(ts !== undefined ? { timestamp: ts } : {}),
                            source: isEvent ? "system" : "user",
                            message: fallbackBodyOf(arrival),
                            ...(arrival.inherited_history === 1 ? { is_copied_context: true } : {}),
                            extra: {
                                loop_seq: loop.sequence,
                                turn_seq: turn.sequence,
                                log_entry_id: arrival.id,
                                ...(arrival.source !== null ? { sender: arrival.source } : {}),
                            },
                        });
                    }

                    // 2. Emit asynchronous pre-turn environment observations (`system`) when present.
                    if (ambientPreRows.length > 0) {
                        const ts = normalizeIsoTimestamp(ambientPreRows[0]?.at ?? turn.timestamp);
                        const results: AtifObservationResult[] = ambientPreRows.map((row) => ({
                            content: formatObservationContent(row, session.workspace_id, outputsByStream),
                            extra: {
                                log_entry_id: row.id,
                                coordinate: `${loop.sequence}/${turn.sequence}/${row.sequence}`,
                                op: row.op,
                                origin: row.origin,
                                ...(row.source !== null ? { source: row.source } : {}),
                                status: row.status_rx,
                                active_in_final_packet: row.projection_active === 1,
                                ...(row.proposalDecision !== undefined
                                    ? { proposal: formatProposalMetadata(row.proposalDecision) }
                                    : {}),
                            },
                        }));
                        rawSteps.push({
                            ...(ts !== undefined ? { timestamp: ts } : {}),
                            source: "system",
                            message: "",
                            observation: { results },
                            ...(copiedTurn ? { is_copied_context: true } : {}),
                            extra: {
                                loop_seq: loop.sequence,
                                turn_seq: turn.sequence,
                                kind: "ambient",
                            },
                        });
                    }

                    // 3. Emit the turn's step (`inference` -> LLM `agent` step; deterministic -> `llm_call_count: 0` `agent` step).
                    if (turn.kind === "inference") {
                        const { packet } = evidence.packet(turn);
                        const reasoningRaw = evidence.reasoning(turn) ?? packet?.assistant?.reasoning ?? null;
                        const reasoningContent =
                            typeof reasoningRaw === "string" && reasoningRaw.length > 0 ? reasoningRaw : undefined;

                        const emissionRequests = turnRequests.filter((r) => r.kind === "emission");
                        const acceptedAttempt = turnAttempts.find((a) => a.accepted === 1);
                        const stepModel =
                            turn.model
                            ?? acceptedAttempt?.model
                            ?? emissionRequests[0]?.model
                            ?? undefined;
                        if (defaultModelName === undefined && stepModel !== undefined) {
                            defaultModelName = stepModel;
                        }

                        const toolCalls: AtifToolCall[] = [];
                        const observationResults: AtifObservationResult[] = [];
                        const replyMessages: string[] = [];

                        for (const row of actionRows) {
                            const callId = `call_${loop.sequence}_${turn.sequence}_${row.sequence}`;
                            const projectedCall = fallbackToolCallOf(row);
                            calledTools.set(projectedCall.functionName, {
                                server: projectedCall.server,
                                tool: projectedCall.tool,
                                functionName: projectedCall.functionName,
                            });
                            toolCalls.push({
                                tool_call_id: callId,
                                function_name: projectedCall.functionName,
                                arguments: projectedCall.arguments,
                                extra: {
                                    ...projectedCall.extra,
                                    log_entry_id: row.id,
                                    coordinate: `${loop.sequence}/${turn.sequence}/${row.sequence}`,
                                    status: row.status_rx,
                                },
                            });

                            if (isCallerReplyRow(row)) {
                                const replyText = fallbackBodyOf(row).trim();
                                if (replyText.length > 0) {
                                    replyMessages.push(replyText);
                                }
                            }

                            let subagentRefs: AtifSubagentTrajectoryRef[] | undefined;
                            if (row.op === "work" || row.op === "fork" || (row.op === "send" && row.scheme === "session")) {
                                const parsedAttrs = parseJson(row.attrs, {});
                                const childName =
                                    (isRecord(parsedAttrs) && typeof parsedAttrs.session === "string"
                                        ? parsedAttrs.session
                                        : undefined)
                                    ?? row.hostname
                                    ?? (row.target?.startsWith("session://")
                                        ? row.target.slice("session://".length).split("/")[0]
                                        : undefined);
                                const childTrajectory =
                                    childName !== undefined ? childTrajectoryByName.get(childName) : undefined;
                                if (childTrajectory?.trajectory_id !== undefined) {
                                    subagentRefs = [
                                        {
                                            trajectory_id: childTrajectory.trajectory_id,
                                            ...(childTrajectory.session_id !== undefined
                                                ? { session_id: childTrajectory.session_id }
                                                : {}),
                                        },
                                    ];
                                }
                            } else if (row.op === "bare") {
                                const bareTrajectory = projectBareTrajectory(
                                    row,
                                    runSessionId,
                                    stepModel ?? defaultModelName,
                                    resolveBareReasoningEffort(row, loop.effort),
                                );
                                subagentTrajectories.push(bareTrajectory);
                                if (bareTrajectory.extra?.partial === true) {
                                    hasUnsettledWork = true;
                                }
                                subagentRefs = [
                                    {
                                        trajectory_id: bareTrajectory.trajectory_id!,
                                        session_id: runSessionId,
                                    },
                                ];
                            }

                            observationResults.push({
                                source_call_id: callId,
                                content: formatObservationContent(row, session.workspace_id, outputsByStream),
                                ...(subagentRefs !== undefined ? { subagent_trajectory_ref: subagentRefs } : {}),
                                extra: {
                                    log_entry_id: row.id,
                                    coordinate: `${loop.sequence}/${turn.sequence}/${row.sequence}`,
                                    status: row.status_rx,
                                    state: row.state,
                                    active_in_final_packet: row.projection_active === 1,
                                    ...(row.proposalDecision !== undefined
                                        ? { proposal: formatProposalMetadata(row.proposalDecision) }
                                        : {}),
                                },
                            });
                        }

                        const assistantProse = toolCalls.length === 0 ? (packet?.assistant?.content ?? "") : "";
                        const stepMessage =
                            replyMessages.length > 0
                                ? replyMessages.join("\n\n")
                                : assistantProse.trim().length > 0
                                  ? assistantProse
                                  : "";

                        const stepMetrics = buildStepMetrics(emissionRequests);
                        const rejectedCount = turnAttempts.filter((a) => a.accepted === 0).length;
                        const ts = normalizeIsoTimestamp(turn.completed_at ?? turn.timestamp);

                        rawSteps.push({
                            ...(ts !== undefined ? { timestamp: ts } : {}),
                            source: "agent",
                            ...(stepModel !== undefined ? { model_name: stepModel } : {}),
                            ...(typeof loop.effort === "string" && loop.effort.length > 0
                                ? { reasoning_effort: loop.effort }
                                : {}),
                            message: stepMessage,
                            ...(reasoningContent !== undefined ? { reasoning_content: reasoningContent } : {}),
                            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
                            ...(observationResults.length > 0 ? { observation: { results: observationResults } } : {}),
                            ...(emissionRequests.length > 0 ? { llm_call_count: emissionRequests.length } : {}),
                            ...(stepMetrics !== undefined ? { metrics: stepMetrics } : {}),
                            ...(copiedTurn ? { is_copied_context: true } : {}),
                            extra: {
                                loop_seq: loop.sequence,
                                turn_seq: turn.sequence,
                                turn_id: turn.id,
                                status: turn.status,
                                ...(turn.finish_reason !== null ? { finish_reason: turn.finish_reason } : {}),
                                ...(rejectedCount > 0 ? { rejected_attempts: rejectedCount } : {}),
                            },
                        });
                    } else if (actionRows.length > 0) {
                        const toolCalls: AtifToolCall[] = [];
                        const observationResults: AtifObservationResult[] = [];
                        for (const row of actionRows) {
                            const callId = `call_${loop.sequence}_${turn.sequence}_${row.sequence}`;
                            const projectedCall = fallbackToolCallOf(row);
                            calledTools.set(projectedCall.functionName, {
                                server: projectedCall.server,
                                tool: projectedCall.tool,
                                functionName: projectedCall.functionName,
                            });
                            toolCalls.push({
                                tool_call_id: callId,
                                function_name: projectedCall.functionName,
                                arguments: projectedCall.arguments,
                                extra: {
                                    ...projectedCall.extra,
                                    origin: row.origin,
                                    log_entry_id: row.id,
                                    coordinate: `${loop.sequence}/${turn.sequence}/${row.sequence}`,
                                    status: row.status_rx,
                                },
                            });
                            observationResults.push({
                                source_call_id: callId,
                                content: formatObservationContent(row, session.workspace_id, outputsByStream),
                                extra: {
                                    log_entry_id: row.id,
                                    coordinate: `${loop.sequence}/${turn.sequence}/${row.sequence}`,
                                    status: row.status_rx,
                                    active_in_final_packet: row.projection_active === 1,
                                    ...(row.proposalDecision !== undefined
                                        ? { proposal: formatProposalMetadata(row.proposalDecision) }
                                        : {}),
                                },
                            });
                        }
                        const ts = normalizeIsoTimestamp(turn.completed_at ?? turn.timestamp);
                        rawSteps.push({
                            ...(ts !== undefined ? { timestamp: ts } : {}),
                            source: "agent",
                            message: "",
                            tool_calls: toolCalls,
                            observation: { results: observationResults },
                            llm_call_count: 0,
                            ...(copiedTurn ? { is_copied_context: true } : {}),
                            extra: {
                                producer: turn.producer,
                                kind: turn.kind,
                                loop_seq: loop.sequence,
                                turn_seq: turn.sequence,
                                turn_id: turn.id,
                                status: turn.status,
                            },
                        });
                    }
                }

                if (!sawPublishedArrivalInLoop && loop.prompt.trim().length > 0) {
                    const ts = normalizeIsoTimestamp(loop.claimed_at ?? loop.terminated_at);
                    rawSteps.push({
                        ...(ts !== undefined ? { timestamp: ts } : {}),
                        source: "user",
                        message: loop.prompt,
                        extra: {
                            loop_seq: loop.sequence,
                            unpublished_prompt: true,
                        },
                    });
                }
            }

            if (rawSteps.length === 0) {
                if (!isSubagent) {
                    hasUnsettledWork = true;
                }
                const ts = normalizeIsoTimestamp(session.created_at);
                rawSteps.push({
                    ...(ts !== undefined ? { timestamp: ts } : {}),
                    source: "system",
                    message: "Session initialized with no recorded turns.",
                    extra: { gap_step: true },
                });
            }

            const steps: AtifStep[] = rawSteps.map((step, index) => ({
                step_id: index + 1,
                ...step,
            }));

            const hasAgentWork = steps.some(isSubstantiveAgentStep);
            const subagentsPartial = subagentTrajectories.some((sub) => sub.extra?.partial === true);
            const partial = hasUnsettledWork || (!isSubagent && !hasAgentWork) || subagentsPartial;

            // Aggregate FinalMetrics across own steps and recursive subagent trajectories symmetrically.
            let ownPromptTokens = 0;
            let hasOwnPrompt = false;
            let ownCompletionTokens = 0;
            let hasOwnCompletion = false;
            let ownCachedTokens = 0;
            let hasOwnCached = false;
            let ownCostUsd = 0;
            let hasOwnCost = false;

            for (const step of steps) {
                if (step.metrics === undefined) continue;
                if (typeof step.metrics.prompt_tokens === "number") {
                    ownPromptTokens += step.metrics.prompt_tokens;
                    hasOwnPrompt = true;
                }
                if (typeof step.metrics.completion_tokens === "number") {
                    ownCompletionTokens += step.metrics.completion_tokens;
                    hasOwnCompletion = true;
                }
                if (typeof step.metrics.cached_tokens === "number") {
                    ownCachedTokens += step.metrics.cached_tokens;
                    hasOwnCached = true;
                }
                if (typeof step.metrics.cost_usd === "number") {
                    ownCostUsd += step.metrics.cost_usd;
                    hasOwnCost = true;
                }
            }

            let subagentPromptTokens = 0;
            let hasSubagentPrompt = false;
            let subagentCompletionTokens = 0;
            let hasSubagentCompletion = false;
            let subagentCachedTokens = 0;
            let hasSubagentCached = false;
            let subagentCostUsd = 0;
            let hasSubagentCost = false;
            for (const sub of subagentTrajectories) {
                if (typeof sub.final_metrics?.total_prompt_tokens === "number") {
                    subagentPromptTokens += sub.final_metrics.total_prompt_tokens;
                    hasSubagentPrompt = true;
                }
                if (typeof sub.final_metrics?.total_completion_tokens === "number") {
                    subagentCompletionTokens += sub.final_metrics.total_completion_tokens;
                    hasSubagentCompletion = true;
                }
                if (typeof sub.final_metrics?.total_cached_tokens === "number") {
                    subagentCachedTokens += sub.final_metrics.total_cached_tokens;
                    hasSubagentCached = true;
                }
                if (typeof sub.final_metrics?.total_cost_usd === "number") {
                    subagentCostUsd += sub.final_metrics.total_cost_usd;
                    hasSubagentCost = true;
                }
            }

            const totalPromptTokens =
                hasOwnPrompt || hasSubagentPrompt ? ownPromptTokens + subagentPromptTokens : undefined;
            const totalCompletionTokens =
                hasOwnCompletion || hasSubagentCompletion
                    ? ownCompletionTokens + subagentCompletionTokens
                    : undefined;
            const totalCachedTokens =
                hasOwnCached || hasSubagentCached ? ownCachedTokens + subagentCachedTokens : undefined;
            const totalCostUsd = hasOwnCost || hasSubagentCost ? ownCostUsd + subagentCostUsd : undefined;
            const finalMetricsExtra: Record<string, unknown> = {
                ...(subagentTrajectories.length > 0 ? { subagent_count: subagentTrajectories.length } : {}),
                ...(hasOwnPrompt ? { own_prompt_tokens: ownPromptTokens } : {}),
                ...(hasOwnCompletion ? { own_completion_tokens: ownCompletionTokens } : {}),
                ...(hasOwnCached ? { own_cached_tokens: ownCachedTokens } : {}),
                ...(hasOwnCost ? { own_cost_usd: ownCostUsd } : {}),
                ...(hasSubagentPrompt ? { subagent_prompt_tokens: subagentPromptTokens } : {}),
                ...(hasSubagentCompletion ? { subagent_completion_tokens: subagentCompletionTokens } : {}),
                ...(hasSubagentCached ? { subagent_cached_tokens: subagentCachedTokens } : {}),
                ...(hasSubagentCost ? { subagent_cost_usd: subagentCostUsd } : {}),
            };
            const finalMetrics: AtifFinalMetrics = {
                ...(totalPromptTokens !== undefined ? { total_prompt_tokens: totalPromptTokens } : {}),
                ...(totalCompletionTokens !== undefined ? { total_completion_tokens: totalCompletionTokens } : {}),
                ...(totalCachedTokens !== undefined ? { total_cached_tokens: totalCachedTokens } : {}),
                ...(totalCostUsd !== undefined ? { total_cost_usd: totalCostUsd } : {}),
                total_steps: steps.length,
                ...(Object.keys(finalMetricsExtra).length > 0 ? { extra: finalMetricsExtra } : {}),
            };

            const toolDefinitions: AtifToolDefinition[] = [...calledTools.values()]
                .toSorted((a, b) => a.functionName.localeCompare(b.functionName))
                .flatMap(({ server, tool, functionName }) => {
                    const rawDoc = mcpToolSchemas.get(`${session.workspace_id}:${server}:${tool}`);
                    if (rawDoc === undefined) return [];
                    const def = toOpenAiToolDefinition(functionName, rawDoc);
                    return def !== null ? [def] : [];
                });

            return {
                schema_version: Atif.SCHEMA_VERSION,
                session_id: runSessionId,
                ...(isSubagent ? { trajectory_id: trajectoryId } : {}),
                agent: {
                    name: "plurnk",
                    version: agentVersion,
                    ...(defaultModelName !== undefined ? { model_name: defaultModelName } : {}),
                    ...(toolDefinitions.length > 0 ? { tool_definitions: toolDefinitions } : {}),
                    extra: {
                        session_name: session.name,
                        ...(workspace !== undefined ? { workspace_name: workspace.name } : {}),
                        ...(typeof session.persona === "string" && session.persona.length > 0
                            ? { persona: session.persona }
                            : {}),
                    },
                },
                steps,
                final_metrics: finalMetrics,
                extra: {
                    partial,
                    workspace_id: session.workspace_id,
                    ...(workspace !== undefined ? { workspace_name: workspace.name } : {}),
                    plurnk_session_id: session.id,
                    session_name: session.name,
                    ...(typeof session.title === "string" && session.title.length > 0 ? { title: session.title } : {}),
                    loops: sessionLoops.map((l) => ({
                        sequence: l.sequence,
                        status: l.status,
                        ...(l.terminated_by !== null ? { terminated_by: l.terminated_by } : {}),
                    })),
                },
                ...(subagentTrajectories.length > 0 ? { subagent_trajectories: subagentTrajectories } : {}),
            };
        };

        return projectSessionTrajectory(rootSession, false);
    }
}
