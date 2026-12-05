// {§question-tool} {§session-causal-admission} {§exec-stream}
// Surviving `plurnk.question` stream rehydration and stream close summary formatting.
import type { Effect } from "@plurnk/plurnk-execs";
import ChannelWrite, { type StreamCoordinate, type StreamEventNotify, type WakeSessionNotify } from "../core/ChannelWrite.ts";
import type { RehydratableQuestionRow } from "../core/ClientInteractions.ts";
import GracefulGateSuspendError from "../core/GracefulGateSuspendError.ts";
import LiveSubscription from "../core/LiveSubscription.ts";
import type LiveSubscriptions from "../core/LiveSubscriptions.ts";
import Results, { type SchemeResult } from "../core/results.ts";
import type { PlurnkSchemeContext } from "../core/scheme-types.ts";
import ExecAbort from "./exec-abort.ts";

export interface ActiveExecAbortEntry {
    workspaceId: number;
    sessionId: number;
    turnId: number;
    pathname: string;
    runtime: string;
    effect: Effect;
    isQuestion?: boolean;
    controller: AbortController;
    settled: boolean;
    backgrounded: boolean;
}

export const formatExecCloseSummary = (
    address: string,
    result: SchemeResult,
    channels: ReadonlyArray<readonly [string, number]>,
): string => {
    const ended = Results.isFailed(result) ? result.problem.title.toLowerCase()
        : typeof result.exitCode === "number" ? `completed (exit ${result.exitCode})` : "completed";
    const sizes = channels.map(([channel, size]) => `${channel}=${size} bytes`).join(", ");
    return `${address} ${ended}${sizes === "" ? "" : `; ${sizes}`}`;
};

export const rehydrateExecQuestionInteractions = (args: {
    readonly schemeName: string;
    readonly db: PlurnkSchemeContext["db"];
    readonly rows: readonly RehydratableQuestionRow[];
    readonly liveSubscriptions: LiveSubscriptions;
    readonly activeAborts: Map<number, ActiveExecAbortEntry>;
    readonly activeSpawns: Map<number, Promise<SchemeResult>>;
    readonly rehydrateInteraction: (
        row: RehydratableQuestionRow,
        signal: AbortSignal,
    ) => ReturnType<NonNullable<PlurnkSchemeContext["requestInteraction"]>>;
    readonly streamEventNotify?: StreamEventNotify;
    readonly wakeSessionNotify?: WakeSessionNotify;
}): void => {
    const {
        schemeName,
        db,
        rows,
        liveSubscriptions,
        activeAborts,
        activeSpawns,
        rehydrateInteraction,
        streamEventNotify,
        wakeSessionNotify,
    } = args;
    for (const row of rows) {
        const coordMatch = row.source === null ? null : /^log:\/\/\/(\d+)\/(\d+)\/(\d+)\//u.exec(row.source);
        const coordinate: StreamCoordinate | undefined = coordMatch === null
            ? undefined
            : {
                loop_seq: Number(coordMatch[1]),
                turn_seq: Number(coordMatch[2]),
                sequence: Number(coordMatch[3]),
            };
        const controller = new AbortController();
        activeAborts.set(row.subscriptionId, {
            workspaceId: row.workspaceId,
            sessionId: row.sessionId,
            turnId: row.turnId,
            pathname: row.pathname,
            runtime: "plurnk",
            effect: "read",
            isQuestion: true,
            controller,
            settled: true,
            backgrounded: true,
        });
        const lifecycle = new LiveSubscription({
            db,
            registry: liveSubscriptions,
            identity: {
                workspaceId: row.workspaceId,
                sessionId: row.sessionId,
                entryId: row.entryId,
                target: `${schemeName}://${row.pathname}`,
                subscriptionId: row.subscriptionId,
                scheme: schemeName,
                ...coordinate,
            },
            handle: { cancel: () => controller.abort(ExecAbort.teardownReason()) },
            reaperLoopId: row.loopId,
            release: () => {
                activeAborts.delete(row.subscriptionId);
                activeSpawns.delete(row.subscriptionId);
            },
            notify: streamEventNotify,
            wake: wakeSessionNotify,
        });
        const waitPromise = rehydrateInteraction(row, controller.signal);
        const tail = (async (): Promise<SchemeResult> => {
            try {
                const resolution = await waitPromise;
                const text = `${JSON.stringify(resolution, null, 2)}\n`;
                await ChannelWrite.appendToChannel(db, {
                    producerSessionId: row.sessionId,
                    entryId: row.entryId,
                    channel: "results",
                    chunk: text,
                    mimetype: "application/json",
                    notify: streamEventNotify,
                    coordinate,
                });
                await ChannelWrite.setChannelState(db, {
                    producerSessionId: row.sessionId,
                    entryId: row.entryId,
                    channel: "results",
                    state: "closed",
                    notify: streamEventNotify,
                    coordinate,
                });
                const size = (await db.channel_meta.get<{ contentLength: number }>({
                    entry_id: row.entryId,
                    channel: "results",
                }))?.contentLength ?? text.length;
                const result: SchemeResult = { status: 200, attrs: { action: resolution.action } };
                await lifecycle.close(
                    result,
                    formatExecCloseSummary(`${schemeName}://${row.pathname}`, result, [["results", size]]),
                );
                return result;
            } catch (cause) {
                if (cause instanceof GracefulGateSuspendError) {
                    lifecycle.detach();
                    return { status: 202 };
                }
                await ChannelWrite.setChannelState(db, {
                    producerSessionId: row.sessionId,
                    entryId: row.entryId,
                    channel: "results",
                    state: "errored",
                    notify: streamEventNotify,
                    coordinate,
                });
                const result: SchemeResult = Results.failure(
                    "scheme:exec",
                    "execution-cancelled",
                    499,
                    "Execution of 'plurnk' was cancelled by the service.",
                    {},
                    { runtime: "plurnk", stage: "execution", retryable: false },
                );
                await lifecycle.close(
                    result,
                    formatExecCloseSummary(`${schemeName}://${row.pathname}`, result, [["results", 0]]),
                );
                return result;
            }
        })();
        activeSpawns.set(row.subscriptionId, tail);
        void tail.catch((cause: unknown) => {
            console.error("Rehydrated question execution failed to settle:", cause);
        });
    }
};
