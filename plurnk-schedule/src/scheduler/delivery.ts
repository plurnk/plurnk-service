// {§schedule-delivery} {§schedule-ledger}
// Deterministic `_plurnk` macro step execution, session resolution, stream-conclusion awaiting,
// and transition-hook / bilateral review wakeup delivery (#1900).
import {
    Problems,
    isRecord,
    resolveExecutionStreamTarget,
    summarizeExecutionChannels,
    type LogEntryWire,
    type ProblemDetails,
    type ScheduleStatus,
    type ScheduledStepReceipt,
} from "@plurnk/plurnk-contracts";
import {
    isDeclarativeDefinition,
    isHookScriptAction,
    isScriptDefinition,
    isTriggerMap,
    targetSessionName,
    type ScheduleHookAction,
    type ScheduledToolCall,
} from "../definition.ts";
import {
    ScheduleDeliveryError,
    type ClientCallLowerer,
    type DeliveryOutcome,
    type DeliveryPort,
    type InFlightLoopRecord,
    type ScheduleCallerContext,
    type ScheduleLedgerEntry,
    type ScheduledRule,
    type StreamConcludedWaiter,
    type TriggerEventContext,
} from "./types.ts";
import {
    boundedPreview,
    logUriOf,
    previewOfResult,
    problem,
    streamKey,
} from "./ledger.ts";

const RECENT_CONCLUDED_LIMIT = 128;

export interface ScheduleDeliveryHost {
    readonly port: () => DeliveryPort | null;
    readonly lowerCalls: () => ClientCallLowerer | null;
    readonly isClosing: () => boolean;
    readonly report: (message: string, cause: unknown) => void;
    readonly trackInFlightLoop: (workspaceId: number, loopId: number, record: InFlightLoopRecord) => void;
}

export class ScheduleDeliveryEngine {
    readonly #host: ScheduleDeliveryHost;
    readonly #recentConcluded = new Map<string, Readonly<Record<string, unknown>> | null>();
    readonly #streamWaiters = new Set<StreamConcludedWaiter>();

    constructor(host: ScheduleDeliveryHost) {
        this.#host = host;
    }

    onStreamConcluded(
        workspaceId: number,
        sessionId: number,
        target: string,
        result?: Readonly<Record<string, unknown>>,
    ): void {
        const entryKey = streamKey(workspaceId, sessionId, target);
        let delivered = false;
        for (const waiter of [...this.#streamWaiters]) {
            if (waiter.workspaceId === workspaceId && waiter.sessionId === sessionId && waiter.target === target) {
                this.#streamWaiters.delete(waiter);
                waiter.resolve(result ?? null);
                delivered = true;
            }
        }
        if (!delivered) {
            this.#recentConcluded.set(entryKey, result ?? null);
            if (this.#recentConcluded.size > RECENT_CONCLUDED_LIMIT) {
                const oldest = this.#recentConcluded.keys().next().value;
                if (oldest !== undefined) this.#recentConcluded.delete(oldest);
            }
        }
    }

    hasWaiters(): boolean {
        return this.#streamWaiters.size > 0;
    }

    close(): void {
        for (const waiter of [...this.#streamWaiters]) {
            this.#streamWaiters.delete(waiter);
            waiter.resolve(null);
        }
        this.#recentConcluded.clear();
    }

    async #waitForStreamConclusion(
        port: DeliveryPort,
        workspaceId: number,
        sessionId: number,
        target: string,
    ): Promise<Readonly<Record<string, unknown>> | null> {
        const entryKey = streamKey(workspaceId, sessionId, target);
        if (this.#recentConcluded.has(entryKey)) {
            const cached = this.#recentConcluded.get(entryKey) ?? null;
            this.#recentConcluded.delete(entryKey);
            return cached;
        }
        if (port.readStreams === undefined || this.#host.isClosing()) return null;

        let settled = false;
        const pending = Promise.withResolvers<Readonly<Record<string, unknown>> | null>();
        const finish = (res: Readonly<Record<string, unknown>> | null): void => {
            if (settled) return;
            settled = true;
            this.#streamWaiters.delete(waiter);
            this.#recentConcluded.delete(entryKey);
            pending.resolve(res);
        };
        const waiter: StreamConcludedWaiter = {
            workspaceId,
            sessionId,
            target,
            resolve: finish,
        };
        this.#streamWaiters.add(waiter);
        try {
            const openStreams = await port.readStreams({ workspaceId, sessionId });
            if (settled) return await pending.promise;
            const stillOpen = openStreams.some((stream) => stream.target === target);
            if (!stillOpen || this.#host.isClosing()) {
                finish(this.#recentConcluded.get(entryKey) ?? null);
            }
        } catch (cause) {
            this.#streamWaiters.delete(waiter);
            throw cause;
        }
        return await pending.promise;
    }

    async #resolveOrCreateSession(
        port: DeliveryPort,
        workspaceId: number,
        alias: string,
        targetUri: string,
        persona?: string,
    ): Promise<number> {
        const name = targetSessionName(targetUri);
        const sessions = await port.listSessions(workspaceId);
        const existing = sessions.find((candidate) => candidate.name === name);
        if (existing !== undefined && existing.archivedAt !== undefined && existing.archivedAt !== null) {
            throw new ScheduleDeliveryError(problem(
                "target-archived",
                409,
                `Session '${name}' is archived.`,
                { alias, target: targetUri, retryable: false },
            ));
        }
        if (existing !== undefined) return existing.id;
        if (port.createSession !== undefined) {
            const created = await port.createSession({
                workspaceId,
                name,
                ...(persona === undefined ? {} : { persona }),
            });
            return created.sessionId;
        }
        throw new ScheduleDeliveryError(problem(
            "target-missing",
            404,
            `No session named '${name}' exists in this workspace.`,
            { alias, target: targetUri, retryable: false },
        ));
    }

    async deliverScriptSteps(
        workspaceId: number,
        alias: string,
        calls: readonly ScheduledToolCall[],
        source: string,
    ): Promise<DeliveryOutcome> {
        const port = this.#host.port();
        if (port === null) throw new Error("schedule Scheduler is not started");
        const lowerCalls = this.#host.lowerCalls();
        if (lowerCalls === null || port.dispatchClientAction === undefined) {
            throw new ScheduleDeliveryError(problem(
                "run-unsupported",
                501,
                "Scripted schedule execution is unavailable on this port.",
                { alias, retryable: false },
            ));
        }
        const statements = await lowerCalls(calls, workspaceId);
        const results: ScheduledStepReceipt[] = [];
        let lastLoopId: number | null = null;
        for (let index = 0; index < statements.length; index += 1) {
            const statement = statements[index];
            const step = calls[index] ?? calls[calls.length - 1];
            let capturedLoop: { readonly sessionId: number; readonly loopId: number } | null = null;
            const dispatched = await port.dispatchClientAction({
                workspaceId,
                actor: source,
                statements: [statement],
                onLoop: (loop) => { capturedLoop = loop; },
            });
            const opResult = dispatched[0] ?? { status: 500 };
            const stepLoopId = capturedLoop !== null
                ? (capturedLoop as { readonly sessionId: number; readonly loopId: number }).loopId
                : (typeof opResult.loopId === "number" ? opResult.loopId : null);
            if (stepLoopId !== null) lastLoopId = stepLoopId;

            let logRow: LogEntryWire | undefined;
            const activeLoop = capturedLoop as { readonly sessionId: number; readonly loopId: number } | null;
            if (activeLoop !== null && port.readLog !== undefined) {
                const rows = await port.readLog({
                    workspaceId,
                    sessionId: activeLoop.sessionId,
                    loopId: activeLoop.loopId,
                    limit: 1,
                });
                logRow = rows[0];
            }
            const streamTarget = resolveExecutionStreamTarget(statement, opResult, logRow);

            let stepStatus = opResult.status;
            let stepProblem = opResult.problem;
            let uri: string | undefined = typeof opResult.resource === "string"
                ? opResult.resource
                : logUriOf(logRow);
            let preview: string | undefined = previewOfResult(opResult);

            if (streamTarget !== null && activeLoop !== null) {
                uri = streamTarget;
                const concluded = stepStatus < 400
                    ? await this.#waitForStreamConclusion(port, workspaceId, activeLoop.sessionId, streamTarget)
                    : null;
                if (concluded !== null) {
                    if (typeof concluded.status === "number") stepStatus = concluded.status;
                    const concludedProblem = Problems.fromError({ problem: concluded.problem });
                    if (concludedProblem !== null) stepProblem = concludedProblem;
                }
                if (port.readEntry !== undefined) {
                    const entryRead = await port.readEntry({
                        workspaceId,
                        sessionId: activeLoop.sessionId,
                        target: streamTarget,
                    });
                    const channelSummary = summarizeExecutionChannels(entryRead.entry?.channels);
                    if (channelSummary.errored && stepStatus < 400) stepStatus = 500;
                    if (channelSummary.content !== undefined) {
                        preview = boundedPreview(channelSummary.content) ?? preview;
                    }
                }
            }

            const receipt: ScheduledStepReceipt = {
                index,
                server: step.server,
                tool: step.tool,
                status: stepStatus,
                ...(uri === undefined ? {} : { uri }),
                ...(preview === undefined ? {} : { preview }),
                ...(stepProblem === undefined ? {} : { problem: stepProblem }),
            };
            results.push(receipt);

            if (stepStatus >= 400) {
                const failedProblem: ProblemDetails = stepProblem !== undefined
                    ? { ...stepProblem, alias, step: index, results }
                    : problem(
                        "run-failed",
                        stepStatus,
                        `Scheduled script '${alias}' step ${index} (${step.server}.${step.tool}) failed with status ${stepStatus}.`,
                        { alias, step: index, results, retryable: false },
                    );
                throw new ScheduleDeliveryError(failedProblem);
            }
        }
        return {
            settled: true,
            loopId: lastLoopId,
            results,
        };
    }

    async deliver(
        workspaceId: number,
        rule: ScheduledRule,
        triggerContext?: TriggerEventContext,
    ): Promise<DeliveryOutcome> {
        const port = this.#host.port();
        if (port === null) throw new Error("schedule Scheduler is not started");
        const source = `schedule://${encodeURIComponent(rule.alias)}`;

        if (isScriptDefinition(rule.definition)) {
            return this.deliverScriptSteps(workspaceId, rule.alias, rule.definition.run, source);
        }

        if (isDeclarativeDefinition(rule.definition)) {
            const dueHook = isTriggerMap(rule.definition.on) ? rule.definition.on.due : undefined;
            if (dueHook === undefined) {
                return { settled: false, loopId: null };
            }
            if (isHookScriptAction(dueHook)) {
                return this.deliverScriptSteps(workspaceId, rule.alias, dueHook.run, source);
            }
            const sessionId = await this.#resolveOrCreateSession(
                port,
                workspaceId,
                rule.alias,
                dueHook.target,
                dueHook.persona,
            );
            const prompt = triggerContext === undefined
                ? dueHook.prompt
                : `${dueHook.prompt}\n\nTrigger: ${triggerContext.triggerUri}\nEvent: ${triggerContext.summary}`;
            const loopResponse = await port.runLoop({
                workspaceId,
                sessionId,
                prompt,
                source,
            });
            const loopId = isRecord(loopResponse) && typeof loopResponse.loopId === "number"
                ? loopResponse.loopId
                : null;
            if (loopId !== null) {
                this.#host.trackInFlightLoop(workspaceId, loopId, {
                    alias: rule.alias,
                    settleStatus: true,
                    ...(triggerContext === undefined ? {} : { causalChain: triggerContext.causalChain }),
                });
            }
            return { settled: false, loopId };
        }

        const sessionId = await this.#resolveOrCreateSession(
            port,
            workspaceId,
            rule.alias,
            rule.definition.target,
            rule.definition.persona,
        );
        const prompt = triggerContext === undefined
            ? rule.definition.prompt
            : `${rule.definition.prompt}\n\nTrigger: ${triggerContext.triggerUri}\nEvent: ${triggerContext.summary}`;

        const loopResponse = await port.runLoop({
            workspaceId,
            sessionId,
            prompt,
            source,
            ...(rule.definition.outputSchema === undefined ? {} : { outputSchema: rule.definition.outputSchema }),
        });
        const loopId = isRecord(loopResponse) && typeof loopResponse.loopId === "number"
            ? loopResponse.loopId
            : null;
        if (loopId !== null) {
            this.#host.trackInFlightLoop(workspaceId, loopId, {
                alias: rule.alias,
                settleStatus: true,
                ...(triggerContext === undefined ? {} : { causalChain: triggerContext.causalChain }),
            });
        }
        return { settled: false, loopId };
    }

    async runTransitionHookOrReviewWakeup(
        workspaceId: number,
        rule: ScheduledRule,
        entry: ScheduleLedgerEntry,
        enteredStatus: ScheduleStatus,
        callerContext?: ScheduleCallerContext,
    ): Promise<number | null> {
        const port = this.#host.port();
        if (port === null) return null;
        const { alias, definition } = rule;
        const explicitHook: ScheduleHookAction | undefined =
            isTriggerMap(definition.on)
            && (enteredStatus === "review" || enteredStatus === "done" || enteredStatus === "fail")
                ? definition.on[enteredStatus]
                : undefined;

        const source = `schedule:///rules/${encodeURIComponent(alias)}#${enteredStatus}`;

        if (explicitHook !== undefined) {
            try {
                if (isHookScriptAction(explicitHook)) {
                    const outcome = await this.deliverScriptSteps(
                        workspaceId,
                        alias,
                        explicitHook.run,
                        `schedule://${encodeURIComponent(alias)}`,
                    );
                    return outcome.loopId;
                }
                const sessionId = await this.#resolveOrCreateSession(
                    port,
                    workspaceId,
                    alias,
                    explicitHook.target,
                    explicitHook.persona,
                );
                const loopResponse = await port.runLoop({
                    workspaceId,
                    sessionId,
                    prompt: explicitHook.prompt,
                    source,
                    kind: "event",
                    ...(callerContext?.actor !== undefined ? { actor: callerContext.actor } : {}),
                });
                const loopId = isRecord(loopResponse) && typeof loopResponse.loopId === "number"
                    ? loopResponse.loopId
                    : null;
                if (loopId !== null) {
                    this.#host.trackInFlightLoop(workspaceId, loopId, { alias, settleStatus: false });
                }
                return loopId;
            } catch (cause) {
                this.#host.report(`transition hook '${enteredStatus}' for '${alias}' failed in workspace ${workspaceId}`, cause);
                return null;
            }
        }

        if (enteredStatus === "review" && definition.owner !== undefined && definition.owner.startsWith("session://")) {
            try {
                const persona = !isScriptDefinition(definition) ? definition.persona : undefined;
                const sessionId = await this.#resolveOrCreateSession(
                    port,
                    workspaceId,
                    alias,
                    definition.owner,
                    persona,
                );
                const lines: string[] = [
                    `Schedule obligation '${alias}' entered status 'review'.`,
                    ...(entry.occurrence !== null ? [`occurrence: ${entry.occurrence}`] : []),
                    ...(definition.title !== undefined ? [`title: ${definition.title}`] : []),
                    ...(definition.description !== undefined ? [`description: ${definition.description}`] : []),
                    ...(definition.assignee !== undefined ? [`assignee: ${definition.assignee}`] : []),
                    ...(callerContext?.actor !== undefined
                        ? [`submittedBy: acp://${encodeURIComponent(callerContext.actor.id)} (${callerContext.actor.handle})`]
                        : []),
                    `Settle via plurnk.schedule with {"alias": ${JSON.stringify(alias)}, "status": "done"} or {"alias": ${JSON.stringify(alias)}, "status": "open"}.`,
                ];
                const loopResponse = await port.runLoop({
                    workspaceId,
                    sessionId,
                    prompt: lines.join("\n"),
                    source,
                    kind: "event",
                    ...(callerContext?.actor !== undefined ? { actor: callerContext.actor } : {}),
                });
                const loopId = isRecord(loopResponse) && typeof loopResponse.loopId === "number"
                    ? loopResponse.loopId
                    : null;
                if (loopId !== null) {
                    this.#host.trackInFlightLoop(workspaceId, loopId, { alias, settleStatus: false });
                }
                return loopId;
            } catch (cause) {
                this.#host.report(`review wakeup for '${alias}' failed in workspace ${workspaceId}`, cause);
                return null;
            }
        }

        return null;
    }
}
