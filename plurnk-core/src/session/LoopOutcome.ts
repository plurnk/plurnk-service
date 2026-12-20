// {§message-completion} — one resolution for a loop's address. `ops://<session>/<loop>` is what the loop
// said: the latest SEND reply to the message that started it. A loop that has
// not answered yet is 425; one that ended without answering is how it ended, its terminal problem
// or an empty success. The same resolution serves the model's READ, the `session://` pull, and the
// termination row a concluded child leaves in its parent's log, so those never disagree (#766).
import { isRecord } from "@plurnk/plurnk-contracts";
import type { Db } from "../sql/Db.ts";
import type { SchemeResult } from "@plurnk/plurnk-schemes";
import Results from "../sql/results.ts";

export interface LoopOutcome {
    readonly resource: string;
    readonly result: SchemeResult;
    readonly terminatedBy: string | null;
}

const loopAddress = (session: string, sequence: number): string => `ops://${session}/${sequence}`;

// `null` means no such loop; every other state is a result the caller can publish.
export const loopOutcome = async (
    db: Db,
    workspaceId: number,
    session: string,
    sequence: number,
): Promise<LoopOutcome | null> => {
    const row = await db.turn_source_loop_answer.get<{
        status: number; terminal_result: string | null; terminated_by: string | null; answer: string | null; answer_rx: string | null;
    }>({ workspace_id: workspaceId, session_name: session, loop_seq: sequence });
    if (row === undefined) return null;
    const resource = loopAddress(session, sequence);
    // {§db-migrations}: chapter 3's loops_terminal_result_contract holds the stored result's shape.
    const terminal = row.terminal_result === null ? null : Results.fromRow(row.terminal_result);
    // A loop that ended badly reports how it ended, even when it answered earlier: the failure is
    // the news. Otherwise its answer is what it said.
    if (terminal !== null && Results.isErrorStatus(terminal.status)) {
        return { resource, result: terminal, terminatedBy: row.terminated_by };
    }
    const parsedAnswerRx: unknown = row.answer_rx === null ? null : JSON.parse(row.answer_rx);
    const hasStructuredData = isRecord(parsedAnswerRx) && Object.hasOwn(parsedAnswerRx, "data") && parsedAnswerRx.data !== undefined;
    if (hasStructuredData) {
        const pretty = JSON.stringify(parsedAnswerRx.data, null, 2);
        return {
            resource,
            result: Results.assert({
                status: 200,
                content: pretty,
                mimetype: "application/json",
                data: parsedAnswerRx.data,
            }),
            terminatedBy: row.terminated_by,
        };
    }
    if (row.answer !== null) {
        return { resource, result: Results.assert({ status: 200, content: row.answer, mimetype: "text/markdown" }), terminatedBy: row.terminated_by };
    }
    if (terminal === null) {
        return {
            resource,
            result: Results.failure("scheme:ops", "loop-running", 425, `The execution at ${resource} has not concluded.`, { resource }, { retryable: true }),
            terminatedBy: row.terminated_by,
        };
    }
    return { resource, result: terminal, terminatedBy: row.terminated_by };
};
