import { TurnDisposition, isRecord, writtenOp } from "@plurnk/plurnk-contracts";
// Executing an admitted turn: its ordered statements dispatched, problems and notices recorded, the bare batch when no provider spoke. Split out of TurnRunner, which keeps the delegating entry point.
import type { BareStatement, DispositionStatement, PlurnkStatement } from "@plurnk/plurnk-contracts";
import type SchemeRegistry from "../schemes/SchemeRegistry.ts";
import type { Db } from "../sql/Db.ts";
import type { WriterTier } from "../schemes/scheme-types.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import Turn from "../session/Turn.ts";
import TurnOps from "../packet/TurnOps.ts";
import type NoticeChannel from "../packet/NoticeChannel.ts";
import type ProblemLog from "../packet/ProblemLog.ts";
import type { MintedProblem } from "../packet/ProblemLog.ts";
import StrikeRail, { isProgress, type StrikeOutcome } from "./StrikeRail.ts";
import type Dispatcher from "./Dispatcher.ts";
import type { DispatchResult } from "./Dispatcher.ts";
import type { AppliedProposalResolution } from "./ProposalLifecycle.ts";
import { genAiToolAttributes, genAiToolSpanName } from "../observe/genai.ts";
import { observed } from "../observe/spans.ts";
import { OPS_DISPATCHED, recordCounter } from "../observe/metrics.ts";
import { scheduleTurnOps } from "./turn-scheduler.ts";
import { readOptimisticSettlementMs } from "./optimistic-settlement.ts";
import type BareBatchRunner from "./BareBatchRunner.ts";
import EditSequence from "../schemes/EditSequence.ts";
import { isContextReceipt, reserved, type ContextFit } from "../packet/ContextFit.ts";
import LineAnchors from "../content/line-anchors.ts";
import { ENGINE_PROBLEMS } from "./turn-signals.ts";
import type { ParseErrorInfo } from "./EmissionSplit.ts";
import type { EngineProblemKind, BareBatchResult, BareExecution, AdmittedTurnResult, AdmittedTextSource } from "./TurnRunner.ts";

// The exec scheme's turn settlement: its own hook, read as each execution settles.
const settlesTurnSpawns = (handler: object | undefined): handler is {
    settleTurnSpawns(sessionId: number, turnId: number, timeoutMs: number, signal?: AbortSignal, loopId?: number): Promise<boolean>;
    hasActiveTurnSpawns(sessionId: number, turnId: number): boolean;
    drainInlineSettled(sessionId: number, turnId: number): number;
} => handler !== undefined
    && "settleTurnSpawns" in handler && typeof handler.settleTurnSpawns === "function"
    && "hasActiveTurnSpawns" in handler && typeof handler.hasActiveTurnSpawns === "function"
    && "drainInlineSettled" in handler && typeof handler.drainInlineSettled === "function";

const observesWorkspaceFiles = (statement: PlurnkStatement): boolean => {
    if (!("op" in statement) || statement.op === undefined) return false;
    switch (statement.op) {
        case "read":
        case "find":
        case "edit":
        case "copy":
        case "move":
        case "kill":
        case "bare":
            return true;
        case "send":
        case "done":
        case "fail":
            return (statement.attachments?.length ?? 0) > 0;
        default:
            return false;
    }
};

// {§op-methods-op-dispatch} — the rules an EDIT batch's resolutions applied, as its result's merged fact names them.
const mergedRules = (result: DispatchResult): string[] => Array.isArray(result.merged)
    ? result.merged.flatMap((merge: unknown) => isRecord(merge) && typeof merge.rule === "string" ? [merge.rule] : [])
    : [];

export default class AdmittedTurnExecutor {
    readonly #db: Db;
    readonly #schemes: SchemeRegistry;
    readonly #notices: NoticeChannel;
    readonly #problems: ProblemLog;
    readonly #dispatcher: Dispatcher;
    readonly #bareBatch: BareBatchRunner;
    readonly #publishPassiveTurn: ((args: {
        workspaceId: number;
        sessionId: number;
        loopId: number;
        fit?: ContextFit;
        onDispatch?: (logEntryId: number) => void;
        onSettled?: (logEntryId: number) => void | Promise<void>;
    }) => Promise<{ turnSeq: number } | undefined>) | undefined;
    readonly #reconcileWorkspaceFiles: ((args: { workspaceId: number; sessionId: number; loopId: number; turnId: number }) => Promise<void>) | undefined;

    constructor({ db, schemes, notices, problems, dispatcher, bareBatch, publishPassiveTurn, reconcileWorkspaceFiles }: {
        db: Db;
        schemes: SchemeRegistry;
        notices: NoticeChannel;
        problems: ProblemLog;
        dispatcher: Dispatcher;
        bareBatch: BareBatchRunner;
        publishPassiveTurn?: (args: {
            workspaceId: number;
            sessionId: number;
            loopId: number;
            fit?: ContextFit;
            onDispatch?: (logEntryId: number) => void;
            onSettled?: (logEntryId: number) => void | Promise<void>;
        }) => Promise<{ turnSeq: number } | undefined>;
        reconcileWorkspaceFiles?: (args: { workspaceId: number; sessionId: number; loopId: number; turnId: number }) => Promise<void>;
    }) {
        this.#db = db;
        this.#schemes = schemes;
        this.#notices = notices;
        this.#problems = problems;
        this.#dispatcher = dispatcher;
        this.#bareBatch = bareBatch;
        this.#publishPassiveTurn = publishPassiveTurn;
        this.#reconcileWorkspaceFiles = reconcileWorkspaceFiles;
    }

    // {§turn-record} — source acquisition ends before this seam.
    // Every admitted producer program is scheduled, dispatched, recorded, and
    // completed here; inference is only the model-specific way one program is
    // acquired and supplied with BARE capability.
    async executeAdmittedTurn({
        statements,
        source,
        emission,
        sourceModelCallId = null,
        origin,
        workspaceId,
        sessionId,
        loopId,
        turnId,
        fromSequence,
        maxCommands = Number.POSITIVE_INFINITY,
        failOnOperationError = false,
        recoverableParseErrors = [],
        emptyTurn = false,
        completionAllowed = true,
        bare,
        onBeforeBare,
        fit,
        signal,
        onDispatch,
        onSettled,
    }: {
        statements: readonly PlurnkStatement[];
        source: string | null;
        // {§turn-source-resources} — the admitted emission this turn announces, or null when nothing was admitted
        // from a recorded source. Every caller states it.
        emission: (AdmittedTextSource & { statements: readonly PlurnkStatement[] }) | null;
        sourceModelCallId?: number | null;
        origin: WriterTier;
        workspaceId: number;
        sessionId: number;
        loopId: number;
        turnId: number;
        fromSequence: number;
        maxCommands?: number;
        failOnOperationError?: boolean;
        recoverableParseErrors?: readonly ParseErrorInfo[];
        emptyTurn?: boolean;
        completionAllowed?: boolean;
        bare?: BareExecution;
        onBeforeBare?: () => void;
        // {§tokenomics} — the turn's measure of the budget left for one more result; absent, rows land whole.
        fit?: ContextFit;
        signal?: AbortSignal;
        onDispatch?: (logEntryId: number) => void;
        onSettled?: (logEntryId: number) => void | Promise<void>;
    }): Promise<AdmittedTurnResult> {
        // {§loop-completion}: settlement follows durable message and observation obligations.
        // {§op-shapes} — every WAIT is admitted and dispatched; together they are one park,
        // and the last of them settles the turn.
        const dispositions = statements.filter(TurnDisposition.is);
        const finalOp = dispositions.at(-1);
        if (statements.length === 0 && !emptyTurn) {
            throw new Error("an admitted operation batch must contain operations");
        }
        if (emission === undefined) throw new Error("executeAdmittedTurn requires the admitted emission, or null, to be stated");
        if (emission !== null && source === null) throw new Error("an admitted emission requires its recorded ops source");
        let rowSequence = fromSequence;
        // {§outside-text}: preserve evidence even when no operation was admitted.
        const recordEngineProblem = async (kind: EngineProblemKind, sequence: number, extensions: Record<string, unknown>): Promise<MintedProblem> => {
            const problem = ENGINE_PROBLEMS[kind];
            return await this.#problems.record({
                sessionId,
                loopId,
                turnId,
                sequence,
                origin: "_plurnk",
                source: "rail",
                result: Results.failure("engine:rail", problem.code, problem.status, problem.detail, {}, extensions),
            });
        };
        const emptyTurnRecovery = (hasUnresolvedMessages: boolean): string =>
            hasUnresolvedMessages
                ? 'mcp({ server: "plurnk", tool: "done", aside: "...", arguments: { text: "..." } })'
                : 'mcp({ server: "plurnk", tool: "<tool>", aside: "...", arguments: {} })';
        const waits: DispositionStatement[] = [];
        const pendingEngineErrors: EngineProblemKind[] = [];
        let realCommands = 0;
        let droppedCount = 0;
        const normalizedStatements = await this.#dispatcher.normalizeAnchorPatterns(statements, {
            workspaceId,
            sessionId,
            loopId,
            origin,
        });
        const statementsNormalized = normalizedStatements !== statements;
        const effectiveSource = statementsNormalized && source !== null
            ? TurnOps.renderEmission(normalizedStatements)
            : source;
        const effectiveEmission = statementsNormalized && emission !== null
            ? {
                ...emission,
                statements: [...normalizedStatements],
                content: TurnOps.renderEmission(normalizedStatements),
            }
            : emission;
        const scheduled = scheduleTurnOps(normalizedStatements);
        const executed: PlurnkStatement[] = [];
        const logSelectionMaxId = (await this.#db.engine_log_selection_high_water.get<{ max_id: number }>({
            session_id: sessionId,
        }))?.max_id;
        if (logSelectionMaxId === undefined) {
            throw new Error(`log selection boundary could not be resolved for session ${sessionId}`);
        }
        const hasMultiEdit = scheduled.filter((statement) =>
            statement.op === "edit" || (statement.op === "kill" && statement.lineMarker !== null)).length >= 2;
        const editSequence = hasMultiEdit || scheduled.some((statement) =>
            (statement.op === "edit" || statement.op === "kill") && LineAnchors.hasAnchor(statement.lineMarker))
            ? new EditSequence() : undefined;
        const numericBatches = new Map(await this.#dispatcher.planNumericEditBatches(scheduled, workspaceId, sessionId, maxCommands));
        const batchLeadResults = new Map<PlurnkStatement, DispatchResult>();
        const recordLeadOutcome = (lead: PlurnkStatement, members: readonly PlurnkStatement[], leadResult: DispatchResult): void => {
            if (lead.op !== "edit") return;
            if (this.#dispatcher.didBatchSettle(lead)) {
                batchLeadResults.set(lead, leadResult);
                return;
            }
            const remaining = members.slice(1).filter((m): m is typeof lead => m.op === "edit");
            if (remaining.length >= 2) {
                const nextLead = remaining[0];
                for (const [idx, member] of remaining.entries()) {
                    numericBatches.set(member, { lead: nextLead, index: idx, members: remaining });
                }
            } else if (remaining.length === 1) {
                numericBatches.delete(remaining[0]);
            }
        };
        let bareResults: ReadonlyMap<BareStatement, BareBatchResult> = new Map();
        const outcomes: StrikeOutcome[] = [];
        let progressed = false;
        const results: DispatchResult[] = [];
        if (effectiveSource !== null) {
            await Turn.recordSource(this.#db, turnId, "ops", effectiveSource, {
                modelCallId: sourceModelCallId,
            });
        }
        // {§turn-source-resources} — the turn's next sequence after its recorded inputs and before its
        // operations, written after the selection snapshot so the emission's own program cannot select it.
        if (effectiveEmission !== null) {
            const id = await this.#dispatcher.writeEmission({ ...effectiveEmission, sessionId, loopId, turnId, sequence: rowSequence++ });
            onDispatch?.(id);
            await onSettled?.(id);
        }
        let parseErrorsRecorded = false;
        const recordRecoverableParseErrors = async (): Promise<void> => {
            if (parseErrorsRecorded) return;
            parseErrorsRecorded = true;
            for (const error of recoverableParseErrors) {
                const recorded = await this.#problems.record({
                    sessionId,
                    loopId,
                    turnId,
                    sequence: rowSequence++,
                    origin,
                    source: "grammar",
                    result: Results.failure(
                        "grammar:parser",
                        "invalid-expression-syntax",
                        400,
                        error.message,
                        {},
                        {
                            line: error.line,
                            column: error.column,
                            source: error.source,
                            stage: "parse",
                            siblingsRetained: true,
                            // {§parse-recovery}: the parser's working form rides as the Problem's recovery.
                            ...(error.recovery === undefined ? {} : { recovery: error.recovery }),
                            retryable: false,
                        },
                    ),
                    // {§parse-recovery} The statement the parser refused rides the row, outside its body.
                    ...(error.attempt === undefined ? {} : { attrs: { attempt: error.attempt } }),
                });
                outcomes.push({ op: null, status: recorded.result.status, problemType: recorded.result.problem?.type ?? null });
                onDispatch?.(recorded.id);
                await onSettled?.(recorded.id);
            }
        };

        const hasActiveTurnSpawns = (): boolean => {
            const execHandler = this.#schemes.get("exec");
            return settlesTurnSpawns(execHandler) && execHandler.hasActiveTurnSpawns(sessionId, turnId);
        };
        const settleStatementSpawns = async (): Promise<void> => {
            const execHandler = this.#schemes.get("exec");
            if (!settlesTurnSpawns(execHandler)) return;
            const hasUnpublished = await this.#db.drain_has_unpublished_waking_messages.get({ loop_id: loopId }) !== undefined;
            await execHandler.settleTurnSpawns(sessionId, turnId, hasUnpublished ? 0 : readOptimisticSettlementMs(), signal, loopId);
            const inlineClosed = execHandler.drainInlineSettled(sessionId, turnId);
            if (inlineClosed > 0) {
                await Turn.acknowledgeInlineSpawns(this.#db, turnId, inlineClosed);
            }
        };
        const clearInlineSpawns = (): void => {
            const execHandler = this.#schemes.get("exec");
            if (settlesTurnSpawns(execHandler)) execHandler.drainInlineSettled(sessionId, turnId);
        };
        let workspaceFilesDirty = false;

        try {
        const emissionIndices = new Map(effectiveEmission?.statements.map((statement, index) => [statement, index]));
        for (const [index, scheduledStatement] of scheduled.entries()) {
            const emissionIndex = emissionIndices.get(scheduledStatement);
            signal?.throwIfAborted();
            if (!TurnDisposition.is(scheduledStatement) && realCommands >= maxCommands) {
                droppedCount++;
                continue;
            }
            const statement = scheduledStatement;
            if (scheduledStatement === finalOp) {
                await recordRecoverableParseErrors();
                await settleStatementSpawns();
            }
            if (observesWorkspaceFiles(statement) && (workspaceFilesDirty || hasActiveTurnSpawns())) {
                await this.#reconcileWorkspaceFiles?.({ workspaceId, sessionId, loopId, turnId });
                workspaceFilesDirty = hasActiveTurnSpawns();
            }
            const toolCoordinate =
                bare !== undefined ? `${bare.loopSequence}/${bare.turnSequence}/${rowSequence}` : undefined;
            const toolAttrs = genAiToolAttributes(statement, toolCoordinate);
            const { result, commandsExecuted, commandsOmitted } = await observed(
                genAiToolSpanName(toolAttrs["gen_ai.tool.name"]),
                { op: writtenOp(statement), ...toolAttrs },
                async (span) => {
                    let dispatchResult: DispatchResult;
                    let executedCount = 1;
                    let omittedCount = 0;
                    if (statement.op === "bare") {
                        if (bare === undefined) {
                            throw new Error(`${origin} turnOps cannot execute bare without provider acquisition context`);
                        }
                        if (!bareResults.has(statement)) {
                            const bareStatements: BareStatement[] = [];
                            for (const candidate of scheduled.slice(index)) {
                                if (candidate.op !== "bare" || bareStatements.length >= maxCommands - realCommands) break;
                                bareStatements.push(candidate);
                            }
                            onBeforeBare?.();
                            const batch = await this.#bareBatch.runBareBatch({
                                statements: bareStatements,
                                preparePrompt: (bareStatement) => this.#dispatcher.prepareBarePrompt({
                                    statement: bareStatement, workspaceId, sessionId, loopId, turnId, origin,
                                    sequence: rowSequence + bareStatements.indexOf(bareStatement),
                                }),
                                provider: bare.provider,
                                turnId,
                                workspaceId,
                                sessionId,
                                loopId,
                                loopSequence: bare.loopSequence,
                                turnSequence: bare.turnSequence,
                                signal: bare.signal,
                                notice: (notice) => this.#notices.push(workspaceId, sessionId, loopId, notice),
                            });
                            bareResults = new Map(batch.map((item) => [item.statement, item]));
                        }
                        const bareResult = bareResults.get(statement);
                        if (bareResult === undefined) {
                            throw new Error("BARE statement reached dispatch without its batch result");
                        }
                        dispatchResult = await this.#dispatcher.recordBareResult({
                            statement,
                            emissionIndex,
                            workspaceId,
                            sessionId,
                            loopId,
                            turnId,
                            sequence: rowSequence,
                            origin,
                            onDispatch,
                            onSettled,
                        }, bareResult.result, bareResult.modelCallId);
                    } else {
                        const batchInfo = statement.op === "edit" ? numericBatches.get(statement) : undefined;
                        const execution = batchInfo !== undefined && batchInfo.index > 0 && batchLeadResults.has(batchInfo.lead)
                            ? await this.#dispatcher.recordBatchedEditSibling(
                                {
                                    statement,
                                    emissionIndex,
                                    workspaceId,
                                    sessionId,
                                    loopId,
                                    turnId,
                                    sequence: rowSequence,
                                    origin,
                                    logSelectionMaxId,
                                    editSequence,
                                    remainingCommands: maxCommands - realCommands,
                                    failOnOperationError,
                                    ...(fit === undefined ? {} : { fit: reserved(fit, scheduled.length - index - 1) }),
                                    onDispatch,
                                    onSettled,
                                },
                                batchInfo.lead,
                                batchInfo.index,
                                batchLeadResults.get(batchInfo.lead)!,
                            )
                            : await this.#dispatcher.dispatch({
                                statement,
                                emissionIndex,
                                workspaceId,
                                sessionId,
                                loopId,
                                turnId,
                                sequence: rowSequence,
                                origin,
                                logSelectionMaxId,
                                editSequence,
                                ...(batchInfo !== undefined && batchInfo.index === 0 ? { editBatchMembers: batchInfo.members } : {}),
                                remainingCommands: maxCommands - realCommands,
                                failOnOperationError,
                                ...(fit === undefined ? {} : { fit: reserved(fit, scheduled.length - index - 1) }),
                                onDispatch,
                                onSettled,
                            });
                        ({ result: dispatchResult, commandsExecuted: executedCount, commandsOmitted: omittedCount } = execution);
                        if (batchInfo !== undefined && batchInfo.index === 0) {
                            recordLeadOutcome(batchInfo.lead, batchInfo.members, dispatchResult);
                        }
                    }
                    span.setAttribute("status", dispatchResult.status);
                    recordCounter(OPS_DISPATCHED, { op: writtenOp(statement), status: dispatchResult.status });
                    return { result: dispatchResult, commandsExecuted: executedCount, commandsOmitted: omittedCount };
                },
            );
            outcomes.push({ op: writtenOp(statement), status: result.status, problemType: result.problem?.type ?? null });
            progressed ||= isProgress(statement, result.status);
            executed.push(statement);
            results.push(result);
            if (!TurnDisposition.is(statement)) realCommands += commandsExecuted;
            droppedCount += commandsOmitted;
            rowSequence += Results.rowsWritten(result);
            if (failOnOperationError && result.status >= 400 && !isContextReceipt(result)) {
                throw new OperationFailureError(result);
            }
            // {§op-methods-op-dispatch} — every applied resolution is also a notice, so the row's
            // `merged` fact is never the only place it is said.
            for (const rule of mergedRules(result)) {
                this.#notices.push(workspaceId, sessionId, loopId, {
                    source: "engine:slicer",
                    kind: "edit_merged",
                    level: "warn",
                    directive: "Inspect the row's merged coordinates before editing adjacent lines.",
                    message: `edit resolution applied: ${rule}; the row's merged fact has the coordinates.`,
                });
            }
            if ("runtime" in statement && statement.runtime !== "plurnk" && result.status < 400) {
                await settleStatementSpawns();
                workspaceFilesDirty = true;
            }
            if (TurnDisposition.is(scheduledStatement) && result.status < 400) waits.push(scheduledStatement);
        }
        signal?.throwIfAborted();
        if (finalOp === undefined) {
            await recordRecoverableParseErrors();
            await settleStatementSpawns();
        }
        } finally {
            clearInlineSpawns();
        }
        if (droppedCount > 0) pendingEngineErrors.push("max_commands_exceeded");
        const completionEligible = completionAllowed && droppedCount === 0 && recoverableParseErrors.length === 0;
        const unresolved = await this.#db.message_unanswered_count.get<{ count: number }>({ loop_id: loopId });
        const unresolvedCount = unresolved!.count;
        const emptyRecovery = emptyTurn && (!completionEligible || unresolvedCount > 0);
        if (emptyRecovery) pendingEngineErrors.push("no_operation");
        for (const kind of pendingEngineErrors) {
            const extensions = kind === "no_operation" ? {
                stage: "dispatch-admission",
                recovery: emptyTurnRecovery(unresolvedCount > 0),
                retryable: false,
            } : {
                operationLimit: maxCommands,
                omittedOperations: droppedCount,
                stage: "dispatch-admission",
                recovery: "Continue with no more than the configured operation limit.",
                retryable: false,
            };
            const recorded = await recordEngineProblem(kind, rowSequence++, extensions);
            if (kind === "max_commands_exceeded") {
                onDispatch?.(recorded.id);
                await onSettled?.(recorded.id);
            }
        }
        const flushPassive = this.#publishPassiveTurn === undefined
            ? undefined
            : async (): Promise<void> => {
                await this.#publishPassiveTurn?.({ workspaceId, sessionId, loopId, fit, onDispatch, onSettled });
            };
        const turnStatus = await this.#dispatcher.settleProgram({ workspaceId, sessionId, loopId, turnId, origin }, waits, completionEligible, flushPassive);
        await Turn.complete(this.#db, turnId, turnStatus);
        return {
            status: turnStatus,
            outcomes,
            progressed,
            fingerprint: emptyTurn ? StrikeRail.fingerprintEmptyTurn(source ?? "") : StrikeRail.fingerprintTurn(executed, results),
            emptyTurn: emptyRecovery,
        };
    }

    // {§proposal} {§session-causal-admission} Complete an open model inference turn that suspended on
    // a human `review` proposal before graceful daemon shutdown and woke once its decision was recorded.
    async resumeAdmittedTurn({
        statements,
        workspaceId,
        sessionId,
        loopId,
        turnId,
        maxCommands = Number.POSITIVE_INFINITY,
        completionAllowed = true,
        bare,
        onBeforeBare,
        fit,
        signal,
        onDispatch,
        onSettled,
    }: {
        statements: readonly PlurnkStatement[];
        workspaceId: number;
        sessionId: number;
        loopId: number;
        turnId: number;
        maxCommands?: number;
        completionAllowed?: boolean;
        bare?: BareExecution;
        onBeforeBare?: () => void;
        fit?: ContextFit;
        signal?: AbortSignal;
        onDispatch?: (logEntryId: number) => void;
        onSettled?: (logEntryId: number) => void | Promise<void>;
    }): Promise<AdmittedTurnResult> {
        const proposalRow = await this.#db.turn_rehydrated_proposal.get<{
            id: number;
            sequence: number;
            rx: string;
            attrs: string;
            decision: "accept" | "reject" | "cancel";
            body: string | null;
            outcome: string | null;
        }>({ turn_id: turnId });
        if (proposalRow === undefined) {
            throw new Error(`Turn ${turnId} resumed without a decided proposed row.`);
        }
        const dispositions = statements.filter(TurnDisposition.is);
        const finalOp = dispositions.at(-1);
        const normalizedStatements = await this.#dispatcher.normalizeAnchorPatterns(statements, {
            workspaceId,
            origin: "model",
        });
        const scheduled = scheduleTurnOps(normalizedStatements);
        const rawAttrs: unknown = JSON.parse(proposalRow.attrs);
        const attrsRecord = isRecord(rawAttrs) ? { ...rawAttrs } : {};
        const emissionIndex = typeof attrsRecord.emissionIndex === "number" ? attrsRecord.emissionIndex : undefined;
        delete attrsRecord.emissionIndex;
        const baseRx = Results.fromRow(proposalRow.rx);
        const originalResult: DispatchResult = {
            ...baseRx,
            ...(Object.keys(attrsRecord).length > 0 ? { attrs: attrsRecord } : {}),
        };
        const targetStmt = emissionIndex !== undefined ? normalizedStatements[emissionIndex] : undefined;
        let scheduledIndex = targetStmt !== undefined ? scheduled.indexOf(targetStmt) : -1;
        if (scheduledIndex < 0) {
            scheduledIndex = 0;
        }
        const proposedStatement = scheduled[scheduledIndex];
        if (proposedStatement === undefined) {
            throw new Error(`Turn ${turnId} has no statement at scheduled index ${scheduledIndex}.`);
        }

        const logSelectionMaxId = (await this.#db.engine_log_selection_high_water.get<{ max_id: number }>({
            session_id: sessionId,
        }))?.max_id ?? 0;
        const hasMultiEdit = scheduled.filter((statement) =>
            statement.op === "edit" || (statement.op === "kill" && statement.lineMarker !== null)).length >= 2;
        const editSequence = hasMultiEdit || scheduled.some((statement) =>
            (statement.op === "edit" || statement.op === "kill") && LineAnchors.hasAnchor(statement.lineMarker))
            ? new EditSequence() : undefined;
        const numericBatches = new Map(await this.#dispatcher.planNumericEditBatches(scheduled, workspaceId, sessionId, maxCommands));
        const batchLeadResults = new Map<PlurnkStatement, DispatchResult>();
        const recordLeadOutcome = (lead: PlurnkStatement, members: readonly PlurnkStatement[], leadResult: DispatchResult): void => {
            if (lead.op !== "edit") return;
            if (this.#dispatcher.didBatchSettle(lead)) {
                batchLeadResults.set(lead, leadResult);
                return;
            }
            const remaining = members.slice(1).filter((m): m is typeof lead => m.op === "edit");
            if (remaining.length >= 2) {
                const nextLead = remaining[0];
                for (const [idx, member] of remaining.entries()) {
                    numericBatches.set(member, { lead: nextLead, index: idx, members: remaining });
                }
            } else if (remaining.length === 1) {
                numericBatches.delete(remaining[0]);
            }
        };

        const hasActiveTurnSpawns = (): boolean => {
            const execHandler = this.#schemes.get("exec");
            return settlesTurnSpawns(execHandler) && execHandler.hasActiveTurnSpawns(sessionId, turnId);
        };
        const settleStatementSpawns = async (): Promise<void> => {
            const execHandler = this.#schemes.get("exec");
            if (!settlesTurnSpawns(execHandler)) return;
            const hasUnpublished = await this.#db.drain_has_unpublished_waking_messages.get({ loop_id: loopId }) !== undefined;
            await execHandler.settleTurnSpawns(sessionId, turnId, hasUnpublished ? 0 : readOptimisticSettlementMs(), signal, loopId);
            const inlineClosed = execHandler.drainInlineSettled(sessionId, turnId);
            if (inlineClosed > 0) {
                await Turn.acknowledgeInlineSpawns(this.#db, turnId, inlineClosed);
            }
        };
        const clearInlineSpawns = (): void => {
            const execHandler = this.#schemes.get("exec");
            if (settlesTurnSpawns(execHandler)) execHandler.drainInlineSettled(sessionId, turnId);
        };

        const waits: DispositionStatement[] = [];
        const outcomes: StrikeOutcome[] = [];
        const executed: PlurnkStatement[] = [];
        const results: DispatchResult[] = [];
        let progressed = false;
        let realCommands = scheduledIndex;
        let droppedCount = 0;
        let rowSequence = proposalRow.sequence;
        let workspaceFilesDirty = false;
        let bareResults: ReadonlyMap<BareStatement, BareBatchResult> = new Map();

        const resolution: AppliedProposalResolution = {
            decision: proposalRow.decision,
            ...(proposalRow.body === null ? {} : { body: proposalRow.body }),
            ...(proposalRow.outcome === null ? {} : { outcome: proposalRow.outcome }),
        };

        try {
            const proposedCoordinate =
                bare !== undefined ? `${bare.loopSequence}/${bare.turnSequence}/${rowSequence}` : undefined;
            const proposedToolAttrs = genAiToolAttributes(proposedStatement, proposedCoordinate);
            const settledFirst = await observed(
                genAiToolSpanName(proposedToolAttrs["gen_ai.tool.name"]),
                { op: writtenOp(proposedStatement), ...proposedToolAttrs },
                async (span) => {
                    const settled = await this.#dispatcher.settleRehydratedProposal(
                        {
                            statement: proposedStatement,
                            emissionIndex,
                            workspaceId,
                            sessionId,
                            loopId,
                            turnId,
                            sequence: rowSequence,
                            origin: "model",
                            logSelectionMaxId,
                            editSequence,
                            remainingCommands: maxCommands - realCommands,
                            failOnOperationError: false,
                            ...(fit === undefined ? {} : { fit: reserved(fit, scheduled.length - scheduledIndex - 1) }),
                            onDispatch,
                            onSettled,
                        },
                        originalResult,
                        proposalRow.id,
                        resolution,
                    );
                    span.setAttribute("status", settled.result.status);
                    recordCounter(OPS_DISPATCHED, { op: writtenOp(proposedStatement), status: settled.result.status });
                    return settled;
                },
            );
            const leadBatchInfo = proposedStatement.op === "edit" ? numericBatches.get(proposedStatement) : undefined;
            if (leadBatchInfo !== undefined && leadBatchInfo.index === 0) {
                batchLeadResults.set(leadBatchInfo.lead, settledFirst.result);
            }
            outcomes.push({
                op: writtenOp(proposedStatement),
                status: settledFirst.result.status,
                problemType: settledFirst.result.problem?.type ?? null,
            });
            progressed ||= isProgress(proposedStatement, settledFirst.result.status);
            executed.push(proposedStatement);
            results.push(settledFirst.result);
            if (!TurnDisposition.is(proposedStatement)) realCommands += settledFirst.commandsExecuted;
            droppedCount += settledFirst.commandsOmitted;
            rowSequence += Results.rowsWritten(settledFirst.result);
            for (const rule of mergedRules(settledFirst.result)) {
                this.#notices.push(workspaceId, sessionId, loopId, {
                    source: "engine:slicer",
                    kind: "edit_merged",
                    level: "warn",
                    directive: "Inspect the row's merged coordinates before editing adjacent lines.",
                    message: `edit resolution applied: ${rule}; the row's merged fact has the coordinates.`,
                });
            }
            if ("runtime" in proposedStatement && proposedStatement.runtime !== "plurnk" && settledFirst.result.status < 400) {
                await settleStatementSpawns();
                workspaceFilesDirty = true;
            }
            if (TurnDisposition.is(proposedStatement) && settledFirst.result.status < 400) {
                waits.push(proposedStatement);
            }

            const emissionIndices = new Map(normalizedStatements.map((statement, idx) => [statement, idx]));
            for (let index = scheduledIndex + 1; index < scheduled.length; index++) {
                const statement = scheduled[index];
                const nextEmissionIndex = emissionIndices.get(statement);
                signal?.throwIfAborted();
                if (!TurnDisposition.is(statement) && realCommands >= maxCommands) {
                    droppedCount++;
                    continue;
                }
                if (statement === finalOp) {
                    await settleStatementSpawns();
                }
                if (observesWorkspaceFiles(statement) && (workspaceFilesDirty || hasActiveTurnSpawns())) {
                    await this.#reconcileWorkspaceFiles?.({ workspaceId, sessionId, loopId, turnId });
                    workspaceFilesDirty = hasActiveTurnSpawns();
                }
                const toolCoordinate =
                    bare !== undefined ? `${bare.loopSequence}/${bare.turnSequence}/${rowSequence}` : undefined;
                const toolAttrs = genAiToolAttributes(statement, toolCoordinate);
                const { result: dispatchResult, commandsExecuted, commandsOmitted } = await observed(
                    genAiToolSpanName(toolAttrs["gen_ai.tool.name"]),
                    { op: writtenOp(statement), ...toolAttrs },
                    async (span) => {
                        let innerResult: DispatchResult;
                        let executedCount = 1;
                        let omittedCount = 0;
                        if (statement.op === "bare") {
                            if (bare === undefined) {
                                throw new Error("model turnOps cannot execute bare without provider acquisition context");
                            }
                            if (!bareResults.has(statement)) {
                                const bareStatements: BareStatement[] = [];
                                for (const candidate of scheduled.slice(index)) {
                                    if (candidate.op !== "bare" || bareStatements.length >= maxCommands - realCommands) break;
                                    bareStatements.push(candidate);
                                }
                                onBeforeBare?.();
                                const batch = await this.#bareBatch.runBareBatch({
                                    statements: bareStatements,
                                    preparePrompt: (bareStatement) => this.#dispatcher.prepareBarePrompt({
                                        statement: bareStatement, workspaceId, sessionId, loopId, turnId, origin: "model",
                                        sequence: rowSequence + bareStatements.indexOf(bareStatement),
                                    }),
                                    provider: bare.provider,
                                    turnId,
                                    workspaceId,
                                    sessionId,
                                    loopId,
                                    loopSequence: bare.loopSequence,
                                    turnSequence: bare.turnSequence,
                                    signal: bare.signal,
                                    notice: (notice) => this.#notices.push(workspaceId, sessionId, loopId, notice),
                                });
                                bareResults = new Map(batch.map((item) => [item.statement, item]));
                            }
                            const bareResult = bareResults.get(statement)!;
                            innerResult = await this.#dispatcher.recordBareResult({
                                statement,
                                emissionIndex: nextEmissionIndex,
                                workspaceId,
                                sessionId,
                                loopId,
                                turnId,
                                sequence: rowSequence,
                                origin: "model",
                                onDispatch,
                                onSettled,
                            }, bareResult.result, bareResult.modelCallId);
                        } else {
                            const batchInfo = statement.op === "edit" ? numericBatches.get(statement) : undefined;
                            const execution = batchInfo !== undefined && batchInfo.index > 0 && batchLeadResults.has(batchInfo.lead)
                                ? await this.#dispatcher.recordBatchedEditSibling(
                                    {
                                        statement,
                                        emissionIndex: nextEmissionIndex,
                                        workspaceId,
                                        sessionId,
                                        loopId,
                                        turnId,
                                        sequence: rowSequence,
                                        origin: "model",
                                        logSelectionMaxId,
                                        editSequence,
                                        remainingCommands: maxCommands - realCommands,
                                        failOnOperationError: false,
                                        ...(fit === undefined ? {} : { fit: reserved(fit, scheduled.length - index - 1) }),
                                        onDispatch,
                                        onSettled,
                                    },
                                    batchInfo.lead,
                                    batchInfo.index,
                                    batchLeadResults.get(batchInfo.lead)!,
                                )
                                : await this.#dispatcher.dispatch({
                                    statement,
                                    emissionIndex: nextEmissionIndex,
                                    workspaceId,
                                    sessionId,
                                    loopId,
                                    turnId,
                                    sequence: rowSequence,
                                    origin: "model",
                                    logSelectionMaxId,
                                    editSequence,
                                    ...(batchInfo !== undefined && batchInfo.index === 0 ? { editBatchMembers: batchInfo.members } : {}),
                                    remainingCommands: maxCommands - realCommands,
                                    failOnOperationError: false,
                                    ...(fit === undefined ? {} : { fit: reserved(fit, scheduled.length - index - 1) }),
                                    onDispatch,
                                    onSettled,
                                });
                            ({ result: innerResult, commandsExecuted: executedCount, commandsOmitted: omittedCount } = execution);
                            if (batchInfo !== undefined && batchInfo.index === 0) {
                                recordLeadOutcome(batchInfo.lead, batchInfo.members, innerResult);
                            }
                        }
                        span.setAttribute("status", innerResult.status);
                        recordCounter(OPS_DISPATCHED, { op: writtenOp(statement), status: innerResult.status });
                        return { result: innerResult, commandsExecuted: executedCount, commandsOmitted: omittedCount };
                    },
                );
                outcomes.push({ op: writtenOp(statement), status: dispatchResult.status, problemType: dispatchResult.problem?.type ?? null });
                progressed ||= isProgress(statement, dispatchResult.status);
                executed.push(statement);
                results.push(dispatchResult);
                if (!TurnDisposition.is(statement)) realCommands += commandsExecuted;
                droppedCount += commandsOmitted;
                rowSequence += Results.rowsWritten(dispatchResult);
                for (const rule of mergedRules(dispatchResult)) {
                    this.#notices.push(workspaceId, sessionId, loopId, {
                        source: "engine:slicer",
                        kind: "edit_merged",
                        level: "warn",
                        directive: "Inspect the row's merged coordinates before editing adjacent lines.",
                        message: `edit resolution applied: ${rule}; the row's merged fact has the coordinates.`,
                    });
                }
                if ("runtime" in statement && statement.runtime !== "plurnk" && dispatchResult.status < 400) {
                    await settleStatementSpawns();
                    workspaceFilesDirty = true;
                }
                if (TurnDisposition.is(statement) && dispatchResult.status < 400) waits.push(statement);
            }
            signal?.throwIfAborted();
            if (finalOp === undefined) {
                await settleStatementSpawns();
            }
        } finally {
            clearInlineSpawns();
        }
        const completionEligible = completionAllowed && droppedCount === 0;
        const flushPassive = this.#publishPassiveTurn === undefined
            ? undefined
            : async (): Promise<void> => {
                await this.#publishPassiveTurn?.({ workspaceId, sessionId, loopId, fit, onDispatch, onSettled });
            };
        const turnStatus = await this.#dispatcher.settleProgram(
            { workspaceId, sessionId, loopId, turnId, origin: "model" },
            waits,
            completionEligible,
            flushPassive,
        );
        await Turn.complete(this.#db, turnId, turnStatus);
        return {
            status: turnStatus,
            outcomes,
            progressed,
            fingerprint: StrikeRail.fingerprintTurn(executed, results),
            emptyTurn: false,
        };
    }


}
