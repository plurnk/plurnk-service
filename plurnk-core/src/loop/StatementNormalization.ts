// {§op-methods-op-dispatch} {§parse-recovery}
// Model-originated statement normalization: published `@hash` anchor pattern recovery and self-session `send` -> `done` lowering.
import { PlurnkParser } from "@plurnk/plurnk-parser";
import {
    isExecution,
    isRecord,
    type DoneStatement,
    type MatcherBody,
    type PlurnkStatement,
    type ResourceSelection,
    type SendStatement,
    type TextLineMarker,
} from "@plurnk/plurnk-contracts";
import { LineAnchors } from "../content/index.ts";
import type { Db } from "../sql/Db.ts";
import LogBody from "../content/LogBody.ts";
import { schemeNameOf } from "../sql/plurnk-uri.ts";
import type { WriterTier } from "../schemes/scheme-types.ts";
import SessionControlAddress from "../session/SessionControlAddress.ts";
import SessionName from "../session/SessionName.ts";

const candidateAnchorMarker = (matcher: MatcherBody | null): TextLineMarker | null => {
    if (matcher === null || matcher.dialect !== "glob" || !matcher.raw.includes("@")) return null;
    const parsed = PlurnkParser.lowerToolCall("plurnk", "read", { path: "x", range: matcher.raw });
    if (parsed.items.length !== 1 || parsed.items[0].kind !== "statement" || parsed.items[0].statement.op !== "read") {
        return null;
    }
    const marker = parsed.items[0].statement.lineMarker;
    return marker !== null && LineAnchors.hasAnchor(marker) ? marker : null;
};

const hasCandidateAnchorPattern = (statements: readonly PlurnkStatement[]): boolean =>
    statements.some((statement) => {
        if (isExecution(statement)) return false;
        if (statement.op === "read" || statement.op === "edit" || statement.op === "kill") {
            return statement.lineMarker === null && candidateAnchorMarker(statement.matcher) !== null;
        }
        if (statement.op === "copy" || statement.op === "move") {
            return (statement.source.lineMarker === null && candidateAnchorMarker(statement.source.matcher) !== null)
                || (statement.destination.lineMarker === null && candidateAnchorMarker(statement.destination.matcher) !== null);
        }
        return false;
    });

const hasPublishedAnchor = async (db: Db, workspaceId: number, candidate: TextLineMarker): Promise<boolean> => {
    const anchors = new Set(candidate.marks.flatMap((mark) => typeof mark === "string" ? [mark.slice(0, 6)] : []));
    if (anchors.size === 0) return false;
    for (const anchor of anchors) {
        if (!LineAnchors.isAnchor(anchor)) return false;
        const rows = await db.engine_workspace_published_anchor_receipts.all<{ op: string; rx: string }>({
            workspace_id: workspaceId,
            anchor,
        });
        const anchoredLine = new RegExp(`(?:^|\\n) *[1-9]\\d*<${anchor}>`, "u");
        const matched = rows.some(({ op, rx }) => {
            try {
                const parsed: unknown = JSON.parse(rx);
                if (!isRecord(parsed)) return false;
                if (op === "read") {
                    return Array.isArray(parsed.lineAnchors) && parsed.lineAnchors.includes(anchor);
                }
                const body = LogBody.resolve({
                    op,
                    attrs: null,
                    tx: null,
                    rx: parsed,
                    mimetypeTx: "application/json",
                    mimetypeRx: "application/json",
                });
                return anchoredLine.test(body.content);
            } catch {
                return false;
            }
        });
        if (!matched) return false;
    }
    return true;
};

const isSelfSessionSendCandidate = (statement: PlurnkStatement): statement is SendStatement => {
    if (isExecution(statement) || statement.op !== "send") return false;
    if (statement.headers !== null) return false;
    if (typeof statement.reply === "boolean" || typeof statement.wake === "boolean") return false;
    if (
        statement.actor !== undefined
        && statement.actor !== null
        && (typeof statement.actor !== "string" || statement.actor.length > 0)
    ) {
        return false;
    }
    const hasPayload = (statement.body !== null && statement.body.raw.trim().length > 0)
        || (statement.attachments !== null && statement.attachments.length > 0);
    if (!hasPayload) return false;
    return SessionControlAddress.resolve(statement.target, "send").ok;
};

const isNonReceiptCompanion = (statement: PlurnkStatement): boolean => {
    if (isExecution(statement)) return false;
    if (statement.op === "note") return true;
    return statement.op === "kill" && schemeNameOf(statement.target) === "log";
};

export const normalizeModelStatements = async (
    db: Db,
    statements: readonly PlurnkStatement[],
    context: {
        readonly workspaceId: number;
        readonly sessionId?: number;
        readonly loopId?: number;
        readonly origin: WriterTier;
    },
): Promise<readonly PlurnkStatement[]> => {
    if (context.origin !== "model") {
        return statements;
    }
    const hasAnchorCandidate = hasCandidateAnchorPattern(statements);
    const hasSelfSendCandidate =
        context.sessionId !== undefined
        && context.loopId !== undefined
        && statements.some(isSelfSessionSendCandidate);
    if (!hasAnchorCandidate && !hasSelfSendCandidate) {
        return statements;
    }
    let changed = false;
    let working: readonly PlurnkStatement[] = statements;
    if (hasSelfSendCandidate && context.sessionId !== undefined && context.loopId !== undefined) {
        let sessionName: string | null = null;
        try {
            sessionName = await SessionName.forId(db, context.sessionId);
        } catch {
            sessionName = null;
        }
        if (sessionName !== null) {
            const matchingIndices = new Set<number>();
            for (const [idx, stmt] of working.entries()) {
                if (!isSelfSessionSendCandidate(stmt)) continue;
                const resolved = SessionControlAddress.resolve(stmt.target, "send");
                if (resolved.ok && resolved.authority === sessionName) {
                    matchingIndices.add(idx);
                }
            }
            if (matchingIndices.size > 0) {
                const [openRows, held] = await Promise.all([
                    db.engine_open_messages.all<{ key_path: string }>({ loop_id: context.loopId }),
                    db.loop_live_obligations.get<{ streams: 0 | 1; sessions: 0 | 1; messages: 0 | 1 }>({
                        loop_id: context.loopId,
                    }),
                ]);
                const noHeldObligations =
                    held !== undefined && held.streams === 0 && held.sessions === 0 && held.messages === 0;
                changed = true;
                working = working.map((stmt, idx): PlurnkStatement => {
                    if (!matchingIndices.has(idx) || isExecution(stmt) || stmt.op !== "send") return stmt;
                    const hasSiblingWorkOp = working.some(
                        (other, otherIdx) => otherIdx !== idx && !isNonReceiptCompanion(other),
                    );
                    if (openRows.length >= 1 && !hasSiblingWorkOp && noHeldObligations) {
                        const doneStmt: DoneStatement = {
                            op: "done",
                            aside: stmt.aside,
                            target: null,
                            lineMarker: null,
                            attachments: stmt.attachments,
                            body: stmt.body,
                            position: stmt.position,
                        };
                        return doneStmt;
                    }
                    return { ...stmt, target: null };
                });
            }
        }
    }
    if (!hasAnchorCandidate) {
        return changed ? working : statements;
    }
    const normalizeEndpoint = async (selection: ResourceSelection): Promise<ResourceSelection> => {
        if (selection.lineMarker !== null) return selection;
        const candidate = candidateAnchorMarker(selection.matcher);
        if (candidate === null || !(await hasPublishedAnchor(db, context.workspaceId, candidate))) {
            return selection;
        }
        changed = true;
        return { ...selection, lineMarker: candidate, matcher: null };
    };
    const out: PlurnkStatement[] = [];
    for (const statement of working) {
        if (!isExecution(statement) && (statement.op === "read" || statement.op === "edit" || statement.op === "kill") && statement.lineMarker === null) {
            const candidate = candidateAnchorMarker(statement.matcher);
            if (candidate !== null && await hasPublishedAnchor(db, context.workspaceId, candidate)) {
                changed = true;
                out.push({ ...statement, lineMarker: candidate, matcher: null });
                continue;
            }
        } else if (!isExecution(statement) && (statement.op === "copy" || statement.op === "move")) {
            const source = await normalizeEndpoint(statement.source);
            const destination = await normalizeEndpoint(statement.destination);
            if (source !== statement.source || destination !== statement.destination) {
                out.push({ ...statement, source, destination });
                continue;
            }
        }
        out.push(statement);
    }
    return changed ? out : statements;
};
