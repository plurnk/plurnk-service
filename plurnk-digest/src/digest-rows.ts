import type { ChatMessage, ProviderAccounting, ProviderRequestAccounting, ProviderRequestStorageColumns } from "@plurnk/plurnk-providers";
import type { DigestEvidence, EvidencePacket, OpenEvidence } from "./evidence.ts";

export interface WorkspaceRow { id: number; name: string }
export interface SessionRow {
    id: number;
    workspace_id: number;
    name: string;
    provider_identity: string;
    owner: string;
    origin?: "model" | "client" | "_plurnk";
    parent_session_id?: number | null;
    created_at?: string;
    persona?: string | null;
    title?: string | null;
}
export interface LoopRow {
    id: number;
    session_id: number;
    sequence: number;
    status: number;
    prompt: string;
    prompt_source?: string | null;
    effort?: string | null;
    terminated_by: string | null;
    terminal_result: string | null;
    claimed_at: string | null;
    terminated_at: string | null;
}
export interface ErrorEvidence {
    name: string;
    message: string;
    cause?: ErrorEvidence;
}
interface PacketFailure {
    raw: string;
    error: ErrorEvidence;
}
export interface TurnRow {
    id: number; loop_id: number; sequence: number;
    producer: "model" | "client" | "_plurnk";
    kind: "inference" | "initialization" | "operation" | "maintenance";
    status: number; timestamp: string; completed_at: string | null; has_packet: 0 | 1; has_reasoning: 0 | 1;
    finish_reason: string | null; model: string | null;
    meta: string | null;  // {§provider-surface}, {§provider-instantiation}
    program: string | null;
    packetEchoes: number;
}
export interface PacketEvidence { packet: EvidencePacket | null; packetFailure: PacketFailure | null }
export interface TurnAttemptRow {
    id: number; model_call_id: number; turn_id: number; sequence: number; kind: "emission";
    state: "pending" | "response" | "error"; accepted: number | null;
    failure: string | null; parse_errors: string; attributions: string;
    finish_reason: string | null; model: string; timestamp: string; completed_at: string | null;
    request_model: string; response_model: string | null;
}
export interface InferenceCallRow {
    id: number;
    workspace_id: number;
    turn_id: number;
    sequence: number;
    kind: "emission" | "bare";
    state: "pending" | "response" | "error";
    attributions: string;
    request_model: string;
    timestamp: string;
    completed_at: string | null;
}
export interface ModelCallRow {
    id: number;
    workspace_id: number;
    turn_id: number;
    sequence: number;
    kind: "emission" | "bare";
    state: "pending" | "response" | "error";
    failure: string | null;
    capacity: string | null;
    attributions: string;
    finish_reason: string | null;
    model: string;
    request_model: string;
    response_model: string | null;
    timestamp: string;
    completed_at: string | null;
    turn_attempt_id: number | null;
    accepted: number | null;
    parse_errors: string | null;
    log_entry_id: number | null;
}
export interface ProviderRequestRow extends ProviderRequestStorageColumns<
    "response" | "error" | null,
    "charged" | "estimated" | "unknown" | null
> {
    payloads_retired_at?: string | null;
    accounting: ProviderRequestAccounting | null;
    id: number;
    inference_call_id: number;
    turn_attempt_id: number | null;
    kind: InferenceCallRow["kind"];
    turn_id: number;
    loop_id: number | null;
    session_id: number | null;
    workspace_id: number;
    sequence: number;
    state: "pending" | "settled";
    started_at: string;
    completed_at: string | null;
}
export interface LogToolCallProjection {
    readonly server: string;
    readonly tool: string;
    readonly aside: string;
    readonly arguments: Readonly<Record<string, unknown>>;
}
export interface LogRow {
    target: string | null;
    id: number; session_id: number; loop_id: number; turn_id: number; sequence: number;
    at?: string;
    origin: string; source: string | null; model_call_id: number | null; attrs: string;
    inherited_history?: 0 | 1; ambient_event_id?: number | null;
    op: string | null; scheme: string | null; hostname: string | null; port: number | null;
    pathname: string | null; query: string | null; fragment: string | null;
    tx?: string | null; mimetype_tx?: string;
    rx: string | null; mimetype_rx: string; status_rx: number; state: string; outcome: string | null;
    body?: string;
    toolCall?: LogToolCallProjection | null;
    payloads_purged_at?: string | null;
    initial_folded: string; projection_active: 0 | 1; projection_folded: string;
    proposalDecision?: {
        decision: "accept" | "reject" | "cancel";
        resolver: string;
        body: string | null;
        outcome: string | null;
        decided_at: string;
    };
}
// {§turn-source-resources} — one announced emission: its row's coordinate, its frozen text, whether it is live.
export interface EmissionRow { session_id: number; coordinate: string; content: string; active: 0 | 1 }
// {§digest-forensic-fidelity} — one model-authored EDIT: the scope it authored (the log row's lineMarker
// JSON), the pattern its durable statement carried, and the status it landed with.
export interface EditRow {
    id: number; session_id: number; loop_id: number; turn_id: number; sequence: number;
    pathname: string | null; status_rx: number; line_marker: string | null; pattern: string | null;
}
export const EDIT_FORMS = Object.freeze(["hash", "line", "range", "insert", "column", "prepend", "append", "offset", "pattern", "whole"] as const);
export type EditForm = (typeof EDIT_FORMS)[number];
export interface EditCensus {
    edits: number;
    refused: number;   // status >= 400
    revisits: number;  // an EDIT of a path this session edited within its previous two model turns
    // Every EditForm's count, keyed by its name: built from EDIT_FORMS, so each form is present.
    forms: Record<string, number>;
}
// {§execution-output-identity} — one output's recorded environment; `stream` is the log row's stream address.
export interface ExecutionEnvironmentRow { workspace_id: number; stream: string; env: string }
export interface ExecutionOutputRow {
    workspace_id: number;
    stream: string;
    channel: string;
    content: string;
    state: string;
    producer_result: string | null;
}
export interface ReferenceEntryRow {
    workspace_id: number;
    scheme: string;
    pathname: string;
    content: string;
}
export interface LogCurationEffectRow {
    operation_log_entry_id: number;
    target_log_entry_id: number;
    active_before: 0 | 1;
    active_after: 0 | 1;
    folded_before: string;
    folded_after: string;
}
export interface SessionRollupRow {
    session_id: number; loops: number; turns: number;
    last_status: number | null;
}
export interface OpMixRow { session_id: number; op: string; n: number }
export interface SearchStateRow {
    channel_entries: number;
    derivation_complete: number;
    unfinished: number;
}
export interface DispositionCountRow { disposition: string; n: number }
export interface DispositionRow {
    scheme: string;
    authority: string;
    pathname: string;
    channel: string;
    disposition: string;
    reason: string | null;
}
export interface DerivationStateRow {
    complete: number;
    building: number;
}
// Loaded snapshot + derived index maps, threaded through the renderers so the
// data flow is explicit (no hidden module-level state).
export interface StorageRow { bytes: number; free_bytes: number; auto_vacuum: number }
export interface StorageTableRow { name: string; bytes: number }
export interface DigestModel {
    evidence: DigestEvidence;
    dbPath: string;
    storage: StorageRow & { tables: StorageTableRow[] };
    digestDir: string;
    workspaces: WorkspaceRow[];
    sessions: SessionRow[];
    loops: LoopRow[];
    turns: TurnRow[];
    inferenceCalls: InferenceCallRow[];
    modelCalls: ModelCallRow[];
    turnAttempts: TurnAttemptRow[];
    providerRequests: ProviderRequestRow[];
    logEntries: LogRow[];
    curationEffects: LogCurationEffectRow[];
    sessionsByWorkspace: Map<number, SessionRow[]>;
    loopsBySession: Map<number, LoopRow[]>;
    turnsByLoop: Map<number, TurnRow[]>;
    attemptsByTurn: Map<number, TurnAttemptRow[]>;
    requestsByInferenceCall: Map<number, ProviderRequestRow[]>;
    requestsByAttempt: Map<number, ProviderRequestRow[]>;
    requestsByTurn: Map<number, ProviderRequestRow[]>;
    requestsByLoop: Map<number, ProviderRequestRow[]>;
    requestsBySession: Map<number, ProviderRequestRow[]>;
    requestsByWorkspace: Map<number, ProviderRequestRow[]>;
    logEntriesByTurn: Map<number, LogRow[]>;
    // {§turn-source-resources} — each session's announced emissions by row coordinate, retired ones included.
    emissionRows: EmissionRow[];
    editRows: EditRow[];
    editRowsBySession: Map<number, EditRow[]>;
    // keyed `${workspace_id}:${stream}`; a spawn's environment as recorded on its output ({§execution-output-identity})
    environments: Map<string, Record<string, unknown>>;
    loopsById: Map<number, LoopRow>;
    sessionsById: Map<number, SessionRow>;
    sessionRollups: Map<number, SessionRollupRow>;
    opMixBySession: Map<number, OpMixRow[]>;
    search: {
        channel_entries: number;
        derivation_complete: number;
        indexed: number;
        excluded: number;
        unsearchable: number;
        failed: number;
        dispositions: Array<{
            scheme: string;
            authority: string;
            pathname: string;
            channel: string;
            disposition: string;
            reason: string | null;
        }>;
        unfinished: number;
        derivation_artifacts_complete: number;
        derivation_artifacts_building: number;
    };
}

// {§digest-forensic-fidelity} — provider counters and a separate, loop-local prefix estimate.
export interface CacheLedgerEntry {
    adjacentPrefixTokensEstimate: number | null;
    cachedTokens: number | null;
    inputTokens: number | null;
}

// Programmatic entry options ({§share-packet-names}).
// dbPath is required; digestDir defaults to the bin's test/digest; an optional
// sessionId/workspaceId narrows the digest to one scope instead of the whole DB.
export interface DigestOptions {
    openEvidence: OpenEvidence;
    dbPath: string;
    digestDir?: string;
    sessionId?: number;
    workspaceId?: number;
}

export type RequiemCallRecord = {
    openedAt: string;
    completedAt: string | null;
    state: "open" | "response" | "error";
    requests: Array<{
        provider: string;
        model: string;
        openedAt: string;
        completedAt: string | null;
        state: "open" | "settled";
        accounting: ProviderRequestAccounting | null;
        evidence: unknown;
    }>;
    failure: unknown;
};

export type RequiemSessionReport = {
    sessionId: number;
    sessionName: string;
    messages: ChatMessage[];
    responses: unknown[];
    calls: RequiemCallRecord[];
    accounting: ProviderAccounting;
    testimony: string | null;
};
