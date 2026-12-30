import type { ChatMessage } from "@plurnk/plurnk-providers";
import type {
    DerivationStateRow, DispositionCountRow, DispositionRow, EditRow, EmissionRow,
    ExecutionEnvironmentRow, ExecutionOutputRow, InferenceCallRow, LogCurationEffectRow, LogRow, LoopRow,
    ModelCallRow, OpMixRow, PacketEvidence, ProviderRequestRow, ReferenceEntryRow,
    SearchStateRow, StorageRow, StorageTableRow, TurnAttemptRow, TurnRow, SessionRollupRow,
    SessionRow, WorkspaceRow,
} from "./digest-rows.ts";

// {§digest-evidence-reader}: a validated read projection, not a second persisted packet format.
export interface EvidencePacket {
    readonly assistant: { readonly content: string; readonly reasoning: string | null } | null;
    readonly assistantRaw: unknown;
    readonly attributions: readonly string[];
    readonly attachments: readonly unknown[];
    // {§digest-forensic-fidelity}: the request's measured weight, optional curatable log weight, and the budget its gauge showed (null without one).
    readonly weight: number;
    readonly curationWeight?: number;
    readonly budget: number | null;
    slot(name: "system" | "user"): string;
    // No retained message sections => [], not synthetic empty system/user messages.
    messages(): Array<ChatMessage & { content: string }>;
}

export interface EvidenceRows {
    workspaces: WorkspaceRow[];
    sessions: SessionRow[];
    loops: LoopRow[];
    turns: TurnRow[];
    inferenceCalls: InferenceCallRow[];
    modelCalls: ModelCallRow[];
    turnAttempts: TurnAttemptRow[];
    providerRequests: ProviderRequestRow[];
    logEntries: LogRow[];
    editRows: EditRow[];
    emissionRows: EmissionRow[];
    curationEffects: LogCurationEffectRow[];
    sessionRollupRows: SessionRollupRow[];
    opMixRows: OpMixRow[];
    environmentRows: ExecutionEnvironmentRow[];
    executionOutputs?: ExecutionOutputRow[];
    referenceEntries?: ReferenceEntryRow[];
    searchState: SearchStateRow;
    derivationState: DerivationStateRow;
    dispositionCounts: DispositionCountRow[];
    dispositions: DispositionRow[];
    storage: StorageRow;
    storageTables: StorageTableRow[];
}

export interface DigestEvidence extends Disposable {
    rows(): EvidenceRows;
    packet(turn: TurnRow): PacketEvidence;
    response(modelCallId: number): string | null;
    request(requestId: number): string | null;
    reasoning(turn: TurnRow): string | null;
    textWeight(text: string): number;
}

export type OpenEvidence = (dbPath: string) => DigestEvidence;
