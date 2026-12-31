// Fork a session — branch the log, share the workspace (SPEC {§machine-processes}).
// The branch's claimed row is the fork: sessions_fork_copies_history copies the donor's
// history inside that INSERT ({§machine-processes}, fork.sql).

import {
    PROPOSAL_POLICIES,
    intersectSessionCapabilityScopes,
    isRecord,
    parseStoredSessionCapabilityScope,
    type ProposalPolicy,
    type SessionCapabilityScope,
    type SessionVisibility,
} from "@plurnk/plurnk-contracts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import type { Db } from "../sql/Db.ts";
import ProposalPolicies from "./ProposalPolicies.ts";
import SessionName from "./SessionName.ts";

const CURSOR_ID_PATTERN = /^(before|after):([1-9]\d*)\/([1-9]\d*)\/([1-9]\d*)$/u;
const BARE_COORDINATE_PATTERN = /^(?:log:\/\/\/)?([1-9]\d*)\/([1-9]\d*)\/([1-9]\d*)(?:\/[A-Za-z]+)?$/u;

export interface ForkOptions {
    readonly sourceSessionId?: number;
    readonly throughLogEntryId?: number | null;
    readonly proposalPolicy?: ProposalPolicy | null;
    readonly capabilityScope?: SessionCapabilityScope;
    readonly visibility?: SessionVisibility;
}

export class ForkCursorInvalidError extends Error {
    readonly cursorId: string;

    constructor(cursorId: string, detail: string) {
        super(detail);
        this.name = "ForkCursorInvalidError";
        this.cursorId = cursorId;
    }
}

export default class Fork {
    static async fork(
        db: Db,
        parentSessionId: number,
        name: string | undefined,
        persona?: string | null,
        forkOptions?: ForkOptions,
    ): Promise<number> {
        const parent = await db.session_capability_by_id.get<{
            workspace_id: number;
            capability_scope: string | null;
            proposal_policy: ProposalPolicy | null;
        }>({ id: parentSessionId });
        if (parent === undefined) throw new Error(`fork: session ${parentSessionId} not found`);
        const sourceSessionId = forkOptions?.sourceSessionId ?? parentSessionId;
        let effectiveScope: SessionCapabilityScope = parseStoredSessionCapabilityScope(parent.capability_scope);
        let donorPolicy: ProposalPolicy | null | undefined;
        if (sourceSessionId !== parentSessionId) {
            const donor = await db.session_capability_by_id.get<{
                workspace_id: number;
                capability_scope: string | null;
                proposal_policy: ProposalPolicy | null;
            }>({ id: sourceSessionId });
            if (donor === undefined || donor.workspace_id !== parent.workspace_id) {
                throw new Error(`fork: donor session ${sourceSessionId} does not belong to workspace ${parent.workspace_id}`);
            }
            effectiveScope = intersectSessionCapabilityScopes(
                effectiveScope,
                parseStoredSessionCapabilityScope(donor.capability_scope),
            );
            donorPolicy = donor.proposal_policy;
        }
        if (forkOptions?.capabilityScope !== undefined) {
            effectiveScope = intersectSessionCapabilityScopes(effectiveScope, forkOptions.capabilityScope);
        }
        let resolvedProposalPolicy = forkOptions?.proposalPolicy;
        if (resolvedProposalPolicy === undefined) {
            const rawWsPolicy = await WorkspaceConfig.readRawKey(db, parent.workspace_id, "PLURNK_SERVICE_PROPOSALS");
            const workspacePolicy = PROPOSAL_POLICIES.find((candidate) => candidate === rawWsPolicy) ?? null;
            resolvedProposalPolicy = ProposalPolicies.resolveChildProposalPolicy({
                workspacePolicy,
                parentSessionPolicy: parent.proposal_policy,
                ...(donorPolicy === undefined ? {} : { donorSessionPolicy: donorPolicy }),
            });
        }
        // {§execution-output-identity} The same allocator serves addressless WORK and FORK.
        const options = {
            workspaceId: parent.workspace_id,
            parentSessionId,
            forkSourceSessionId: sourceSessionId,
            forkThroughLogEntryId: forkOptions?.throughLogEntryId ?? null,
            forkSnapshot: true,
            proposalPolicy: resolvedProposalPolicy,
            capabilityScope: effectiveScope,
            ...(persona === undefined ? {} : { persona }),
            ...(forkOptions?.visibility === undefined ? {} : { visibility: forkOptions.visibility }),
        } as const;
        const branch = name === undefined
            ? await SessionName.claimAuto(db, options)
            : await SessionName.claimNamed(db, name, options);
        return branch.id;
    }

    static async isQuiescent(db: Db, sessionId: number): Promise<boolean> {
        const row = await db.fork_session_quiescent.get<{ active_loops: number; open_streams: number }>({ session_id: sessionId });
        return row !== undefined && row.active_loops === 0 && row.open_streams === 0;
    }

    static async resolveCursorThroughId(
        db: Db,
        sourceSessionId: number,
        cursorId: string,
        label: "fork" | "rewind" = "fork",
    ): Promise<number> {
        const match = CURSOR_ID_PATTERN.exec(cursorId);
        if (match === null) {
            throw new ForkCursorInvalidError(cursorId, `Cursor '${cursorId}' is not a valid ${label} cursor.`);
        }
        const position = match[1] === "before" ? "before" : "after";
        const loopSeq = Number(match[2]);
        const turnSeq = Number(match[3]);
        const sequence = Number(match[4]);
        const anchor = await db.fork_resolve_anchor.get<{
            id: number;
            origin: string;
            source: string | null;
            op: string | null;
            state: string;
            status_rx: number;
            attrs: string;
            open_stream_count: number;
        }>({
            session_id: sourceSessionId,
            loop_seq: loopSeq,
            turn_seq: turnSeq,
            sequence,
        });
        if (anchor === undefined) {
            throw new ForkCursorInvalidError(cursorId, `Cursor '${cursorId}' does not exist in this session.`);
        }
        let attrs: Record<string, unknown> = {};
        try {
            const parsed: unknown = JSON.parse(anchor.attrs);
            if (isRecord(parsed)) attrs = parsed;
        } catch {
            attrs = {};
        }
        if (position === "before") {
            const isInboundMessage =
                anchor.origin === "_plurnk" &&
                anchor.op === "send" &&
                (attrs.kind === "message" || attrs.kind === "reply" || typeof attrs.answering === "string");
            if (!isInboundMessage) {
                throw new ForkCursorInvalidError(cursorId, `Cursor '${cursorId}' is not a ${label}able message boundary.`);
            }
            const before = await db.fork_entry_before_anchor.get<{ through_id: number }>({
                session_id: sourceSessionId,
                anchor_id: anchor.id,
            });
            return before?.through_id ?? 0;
        }
        const suppressedInternal =
            (anchor.origin === "_plurnk" && anchor.op === "read" && attrs.kind === "emission") ||
            (anchor.origin === "_plurnk" && anchor.op === "edit" && attrs.kind === "entry_materialized");
        if (
            anchor.op === null ||
            anchor.state === "proposed" ||
            anchor.open_stream_count > 0 ||
            suppressedInternal
        ) {
            throw new ForkCursorInvalidError(cursorId, `Cursor '${cursorId}' is not a settled ${label}able boundary.`);
        }
        return anchor.id;
    }

    static async resolveRewindCursor(
        db: Db,
        sessionId: number,
        rawCursor: string,
    ): Promise<{ readonly cursorId: string; readonly throughId: number }> {
        const trimmed = rawCursor.trim();
        const bare = BARE_COORDINATE_PATTERN.exec(trimmed);
        let canonical = trimmed;
        if (bare !== null) {
            const loopSeq = Number(bare[1]);
            const turnSeq = Number(bare[2]);
            const sequence = Number(bare[3]);
            const anchor = await db.fork_resolve_anchor.get<{
                origin: string;
                op: string | null;
                attrs: string;
            }>({
                session_id: sessionId,
                loop_seq: loopSeq,
                turn_seq: turnSeq,
                sequence,
            });
            if (anchor === undefined) {
                throw new ForkCursorInvalidError(trimmed, `Cursor '${trimmed}' does not exist in this session.`);
            }
            let attrs: Record<string, unknown> = {};
            try {
                const parsed: unknown = JSON.parse(anchor.attrs);
                if (isRecord(parsed)) attrs = parsed;
            } catch {
                attrs = {};
            }
            const isInboundMessage =
                anchor.origin === "_plurnk" &&
                anchor.op === "send" &&
                (attrs.kind === "message" || attrs.kind === "reply" || typeof attrs.answering === "string");
            canonical = `${isInboundMessage ? "before" : "after"}:${loopSeq}/${turnSeq}/${sequence}`;
        }
        const throughId = await Fork.resolveCursorThroughId(db, sessionId, canonical, "rewind");
        return { cursorId: canonical, throughId };
    }
}
