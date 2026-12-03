import { PlurnkParser, parsePath, targetMembers } from "@plurnk/plurnk-parser";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import AmbientMembers from "./AmbientMembers.ts";
import { TurnDisposition, PathSyntax, Validator, isExecution, isRecord } from "@plurnk/plurnk-contracts";
import Turn from "./Turn.ts";
import type { BareStatement, DispositionStatement, DoneStatement, EditStatement, FailStatement, FindStatement, KillStatement, MatcherBody, ParsedPath, PlurnkStatement, ReadStatement, ResourceSelection, SendStatement, TextLineMarker } from "@plurnk/plurnk-contracts";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import type { Db } from "./Db.ts";
import type SchemeRegistry from "./SchemeRegistry.ts";
import type ExecutorRegistry from "./ExecutorRegistry.ts";
import type NoticeChannel from "./NoticeChannel.ts";
import type ProposalLifecycle from "./ProposalLifecycle.ts";
import type ClientInteractions from "./ClientInteractions.ts";
import type { AppliedProposalResolution, ProposalSettlement } from "./ProposalLifecycle.ts";
import { foldAuthorityIntoPath, renderAddress, renderTarget, schemeNameOf } from "./plurnk-uri.ts";
import SessionName from "./SessionName.ts";
import SessionControlAddress from "./SessionControlAddress.ts";
import Namespace from "./namespace.ts";
import FileAddress from "./FileAddress.ts";
import type { WriterTier, PlurnkSchemeContext } from "./scheme-types.ts";
import type { EngineNotifications } from "./notifications.ts";
import SchemeCtxImpl from "./caps/SchemeCtxImpl.ts";
import type LiveSubscriptions from "./LiveSubscriptions.ts";
import type LoopLifecycle from "./LoopLifecycle.ts";
import Results, { OperationFailureError } from "./results.ts";
import EffectPolicy from "../schemes/EffectPolicy.ts";
import type { ExecSource } from "./CoreSchemeServices.ts";
import { InvalidOperationResultError, MessageAttachments, type SchemeCtx, type SchemeHandler, type SchemeResult, type StoredEntryData } from "@plurnk/plurnk-schemes";
import type { LogCurationOutcome, LogCurationPlan } from "../schemes/Log.ts";
import ResourceMutations from "./ResourceMutations.ts";
import ResourceSelector from "./ResourceSelector.ts";
import { primaryTargetOf } from "./statement-primary.ts";
import LogVisibility from "./LogVisibility.ts";
import PacketWire, { type StoredLogRow } from "./packet-wire.ts";
import { isContextReceipt, reserved, resultPrefix, resultSize, unfitResult, type ContextFit } from "./ContextFit.ts";
import { TextCoordinates } from "@plurnk/plurnk-mimetypes/runtime";
import type EntryAddressBinding from "./EntryAddressBinding.ts";
import type { EntryAddressResolution as PreparedRepresentation } from "./EntryAddressBinding.ts";
import SessionControlHandler from "./SessionControlHandler.ts";
import KillHandler from "./KillHandler.ts";
import TurnDispositionHandler, { type CompletionEvidence, type PacketBoundaries } from "./TurnDispositionHandler.ts";
import LogWriter from "./LogWriter.ts";
import LogBody from "./LogBody.ts";
import LogEntryProjection from "./LogEntryProjection.ts";
import DataStatementRunner from "./DataStatementRunner.ts";
import ResourceBindings from "./ResourceBindings.ts";
import type EditSequence from "./EditSequence.ts";
import EntryRepresentation from "./EntryRepresentation.ts";
import DispatchAdmission, { type StorageAdmissionCheck } from "./DispatchAdmission.ts";
import TurnSourceWriter from "./TurnSourceWriter.ts";
import { LineAnchors } from "../content/index.ts";


export type DispatchContext = {
    statement: PlurnkStatement;
    // {§emission-history}: ordinal in this turn's frozen content program, preserved through fan-out.
    emissionIndex?: number;
    workspaceId: number;
    sessionId: number;
    loopId: number;
    turnId: number;
    sequence: number;
    origin: WriterTier;
    // {§connection-lifecycle} — a person's client operation: the session whose log its `log:///`
    // addresses read (null: none).
    client?: { readonly contextSessionId: number | null };
    // The append-only log boundary visible when this admitted program entered
    // execution. Direct single-operation dispatch captures its own boundary.
    logSelectionMaxId?: number;
    editSequence?: EditSequence;
    // Durable identity is available before a proposal can be resolved; the
    // terminal row becomes externally visible only after that proposal settles.
    onDispatch?: (logEntryId: number) => void;
    onSettled?: (logEntryId: number) => void | Promise<void>;
    // {§op-methods-op-dispatch} — set on an operation dispatched on behalf of a glob: the row it writes
    // carries this under `attrs.fanout`, so a client presents the authored statement once.
    fanout?: { readonly target: string; readonly matched: number; readonly index: number; readonly count: number };
    remainingCommands?: number;
    failOnOperationError?: boolean;
    // {§tokenomics} — the turn's measure of the budget left for one more result; absent, a result lands whole.
    fit?: ContextFit;
};

export type DispatchResult = SchemeResult;

interface DispatchExecution {
    result: DispatchResult;
    commandsExecuted: number;
    commandsOmitted: number;
}

type TargetSelection = { result: DispatchResult } | {
    statements: readonly PlurnkStatement[];
    fanout?: { target: string; matched: number };
};

interface ResolvedClientEntryAddress {
    readonly scheme: string;
    readonly authority: string;
    readonly pathname: string;
    readonly target: string;
}

// {§scheme-address} One channel of a representation core computes, as a client reads it.
export interface ComputedClientChannel {
    readonly content: string;
    readonly mimetype: string;
    readonly state: StoredEntryData["channels"][string]["state"];
    readonly weight: number;
}

// {§scheme-address} What a client read acquires: a stored entry's address, the channels of a representation core
// computes, or the scheme's refusal.
export type ClientEntryAcquisition =
    | { readonly kind: "stored"; readonly address: ResolvedClientEntryAddress }
    | { readonly kind: "computed"; readonly target: string; readonly channels: Readonly<Record<string, ComputedClientChannel>> }
    | { readonly kind: "refused"; readonly result: DispatchResult };

export type SchemeMethod = (statement: PlurnkStatement, ctx: SchemeCtx) => Promise<DispatchResult>;
export type UnaryStatement = Exclude<PlurnkStatement, { op: "copy" | "move" }>;
type LogCurationHandler = {
    curate(statement: KillStatement, ctx: SchemeCtx, maxLogEntryId: number): Promise<LogCurationOutcome>;
};

export type SchemeWithEntryAddress = Pick<SchemeHandler, "resolveEntryAddress">;

// Op dispatch ({§op-methods-op-dispatch}): admission, operation-owner routing,
// durable log writing, and proposal lifecycle.
export default class Dispatcher {
    // {§log-kill-scope} The log scheme curates: the hook the registry's log handler publishes.
    static #curates(handler: SchemeHandler): handler is SchemeHandler & LogCurationHandler {
        return "curate" in handler && typeof handler.curate === "function";
    }

    static #failure(code: string, status: number, detail: string): DispatchResult;
    static #failure<F extends Readonly<Record<string, unknown>>>(
        code: string,
        status: number,
        detail: string,
        fields: F,
        extensions?: Readonly<Record<string, unknown>>,
    ): DispatchResult & F;
    static #failure(
        code: string,
        status: number,
        detail: string,
        fields: Readonly<Record<string, unknown>> = {},
        extensions: Readonly<Record<string, unknown>> = {},
    ): DispatchResult {
        return Results.failure("engine:dispatcher", code, status, detail, fields, extensions);
    }

    #db: Db;
    #schemes: SchemeRegistry;
    #mimetypes: Mimetypes;
    #weighContent: (text: string) => number;
    #notices: NoticeChannel;
    #proposals: ProposalLifecycle;
    #interactions: ClientInteractions;
    // Boot-discovered runtime executors, late-injected on Engine — thunked.
    #executors: () => ExecutorRegistry | undefined;
    // Per-loop abort signal, owned by Engine.runLoop — thunked.
    #loopSignal: (loopId: number) => AbortSignal | undefined;
    // {§matcher-dispatch} — the engine's derivation pump, awaited by a scheme whose
    // indexed dialect met a still-deriving index.
    #settleDerivations: (context: PlurnkSchemeContext) => Promise<void>;
    readonly #notify: EngineNotifications;
    // Per-turn running-session READ obligations. {§session-loop-lifecycle}
    #liveSubscriptions: LiveSubscriptions;
    #lifecycle: LoopLifecycle;
    #resourceMutations: ResourceMutations;
    #resourceSelector: ResourceSelector;
    #entryAddresses: EntryAddressBinding;
    readonly #sessionControl: SessionControlHandler;
    readonly #kill: KillHandler;
    readonly #disposition: TurnDispositionHandler;
    readonly #logWriter: LogWriter;
    readonly #dataRun: DataStatementRunner;
    readonly #entries: EntryRepresentation;
    readonly #admission: DispatchAdmission;
    readonly #turnSources: TurnSourceWriter;
    readonly #noteStorageDeletion: ((args: { readonly workspaceId: number }) => Promise<void>) | undefined;

    constructor({ db, lifecycle, schemes, mimetypes, weigh, notices, proposals, interactions, executors, loopSignal, settleDerivations, notify, liveSubscriptions, entryAddresses, checkStorageAdmission, noteStorageDeletion }: {
        db: Db;
        lifecycle: LoopLifecycle;
        schemes: SchemeRegistry;
        mimetypes: Mimetypes;
        weigh: (text: string) => number;
        notices: NoticeChannel;
        proposals: ProposalLifecycle;
        interactions: ClientInteractions;
        executors: () => ExecutorRegistry | undefined;
        loopSignal: (loopId: number) => AbortSignal | undefined;
        settleDerivations: (context: PlurnkSchemeContext) => Promise<void>;
        notify: EngineNotifications;
        liveSubscriptions: LiveSubscriptions;
        entryAddresses: EntryAddressBinding;
        checkStorageAdmission?: StorageAdmissionCheck;
        noteStorageDeletion?: (args: { readonly workspaceId: number }) => Promise<void>;
    }) {
        this.#db = db;
        this.#schemes = schemes;
        this.#mimetypes = mimetypes;
        this.#weighContent = weigh;
        this.#notices = notices;
        this.#proposals = proposals;
        this.#interactions = interactions;
        this.#executors = executors;
        this.#loopSignal = loopSignal;
        this.#settleDerivations = settleDerivations;
        this.#notify = notify;
        this.#liveSubscriptions = liveSubscriptions;
        this.#entryAddresses = entryAddresses;
        this.#lifecycle = lifecycle;
        this.#noteStorageDeletion = noteStorageDeletion;
        this.#admission = new DispatchAdmission({
            db,
            schemes,
            executors,
            ...(checkStorageAdmission === undefined ? {} : { checkStorageAdmission }),
            failure: Dispatcher.#failure,
        });
        this.#dataRun = new DataStatementRunner({
            schemes: this.#schemes,
            liveSubscriptions: this.#liveSubscriptions,
            resolveDataEntryAddress: (args) => this.#entries.resolveDataEntryAddress(args),
            prepareDataRepresentation: (args) => this.#entries.prepareDataRepresentation(args),
            failure: Dispatcher.#failure,
        });
        this.#entries = new EntryRepresentation({
            schemes: this.#schemes,
            weighContent: this.#weighContent,
            liveSubscriptions: this.#liveSubscriptions,
            entryAddresses: this.#entryAddresses,
            dataRun: this.#dataRun,
            workspaceRoot: (workspaceId) => this.#workspaceRoot(workspaceId),
            buildSchemeCtx: (ids) => this.#buildSchemeCtx(ids),
            failure: Dispatcher.#failure,
        });
        this.#resourceSelector = new ResourceSelector({
            schemes,
            prepareDataRepresentation: (args) => this.#entries.prepareDataRepresentation({
                ...args,
                handler: args.handler,
            }),
        });
        this.#resourceMutations = new ResourceMutations({
            schemes,
            liveSubscriptions,
            checkWritable: (statement, origin, workspaceId) => this.#admission.checkWritable(statement, origin, workspaceId),
            editTargetIdentity: (statement, workspaceId, sessionId) => this.#editTargetIdentity(statement, workspaceId, sessionId),
            selection: this.#resourceSelector,
            resolveDataEntryAddress: (args) => this.#entryAddresses.resolve(args),
            readEntry: (scheme, address, ctx) => this.#entries.readEntry(scheme, address, ctx),
            writeEntry: (scheme, address, entry, ctx) => this.#entries.writeEntry(scheme, address, entry, ctx),
            deleteChannel: (scheme, address, channel, ctx) =>
                this.#entries.deleteChannel(scheme, address, channel, ctx),
            applyProposal: (statement, result, resolution, ids) =>
                this.#proposals.sessionApply(statement, result, resolution, ids),
        });
        this.#sessionControl = new SessionControlHandler({
            db: this.#db,
            failure: Dispatcher.#failure,
            resolvePersona: this.#notify.resolvePersona,
            preflightSpawn: this.#notify.preflightSpawn,
        });
        this.#kill = new KillHandler({
            db: this.#db,
            schemes: this.#schemes,
            liveSubscriptions: this.#liveSubscriptions,
            cancelSession: this.#notify.cancelSession,
            resolveDataEntryAddress: (args) => this.#entries.resolveDataEntryAddress(args),
            boundEntryContext: (routedScheme, address, ctx) => this.#entries.boundEntryContext(routedScheme, address, ctx),
            handlerContext: (scheme, ctx, authority) => this.#entries.handlerContext(scheme, ctx, authority),
            deleteEntry: (scheme, address, ctx) => this.#entries.deleteEntry(scheme, address, ctx),
            failure: Dispatcher.#failure,
        });
        this.#disposition = new TurnDispositionHandler({
            db: this.#db,
            lifecycle: this.#lifecycle,
            unobservedFailureCount: this.#unobservedFailureCount.bind(this),
            pendingSet: this.#pendingSet.bind(this),
            hasLiveWork: this.hasLiveWork.bind(this),
            hasPendingCompletions: this.hasPendingCompletions.bind(this),
        });
        this.#logWriter = new LogWriter({ db: this.#db, weighContent: this.#weighContent, extractTarget: this.#extractTarget.bind(this), canonColumns: this.#canonColumns.bind(this), signalToJson: this.#signalToJson.bind(this), isProposal: Dispatcher.#isProposal });
        this.#turnSources = new TurnSourceWriter({
            db: this.#db,
            schemes: this.#schemes,
            weighContent: this.#weighContent,
            logWriter: this.#logWriter,
            buildSchemeCtx: (context) => this.#buildSchemeCtx(context),
            noticeFilePaths: (context) => this.#noticeFilePaths(context),
            notifySettled: (context, logEntryId) => this.#notifySettled(context, logEntryId),
            failure: Dispatcher.#failure,
        });
    }

    // workspace → project_root, memoized: {§fs-namespace} fixes the root immutably at
    // workspace creation, so a process-lifetime cache can never go stale.
    #rootCache = new Map<number, string | null>();

    evictWorkspaceCache(workspaceId: number): void {
        this.#rootCache.delete(workspaceId);
    }
    async #workspaceRoot(workspaceId: number): Promise<string | null> {
        if (this.#rootCache.has(workspaceId)) return this.#rootCache.get(workspaceId) ?? null;
        const row = await this.#db.envelope_get_workspace.get<{ project_root: string | null }>({ id: workspaceId });
        const root = row?.project_root ?? null;
        this.#rootCache.set(workspaceId, root);
        return root;
    }

    // {§fs-namespace} — a file-class target's engine-authored address COLUMNS carry
    // the canonical key; tx keeps the operation spelling after the one durable request-evidence
    // projection. An un-canonicalizable spelling keeps its raw form.
    async #canonColumns(target: { scheme: string | null; pathname: string | null }, workspaceId: number): Promise<void> {
        if (target.scheme !== null || target.pathname === null) return;
        const key = Namespace.canonicalizeSpelling(target.pathname, await this.#workspaceRoot(workspaceId));
        if (key !== null) target.pathname = key;
    }

    async #editTargetIdentity(
        statement: EditStatement,
        workspaceId: number,
        _sessionId: number,
    ): Promise<string | null> {
        const target = this.#extractTarget(statement.target, workspaceId);
        await this.#canonColumns(target, workspaceId);
        return renderTarget(target, await this.#workspaceRoot(workspaceId));
    }

    // {§op-invariants} — a scoped KILL on an entry-bearing scheme is one EDIT with an empty
    // body over the same marker: prepared, gated, and merged as an EDIT while its log row
    // records the model's KILL. Schemes that implement kill() (streams) take the scope themselves;
    // the log's scoped KILL is curation.
    readonly #scopedEntryEdits = new WeakMap<KillStatement, EditStatement>();

    #scopedEntryEdit(statement: PlurnkStatement, workspaceId: number): EditStatement | null {
        if (statement.op === "edit") return statement;
        // {§op-invariants} a scoped kill of an entry empties the span; {§op-invariants} a kill with
        // a matcher removes each selected span, inside its scope when one is given.
        // Both are emptying edits; the log and every scheme with its own kill() keep their own path.
        if (statement.op !== "kill" || (statement.lineMarker === null && statement.matcher === null)) return null;
        const cached = this.#scopedEntryEdits.get(statement);
        if (cached !== undefined) return cached;
        const schemeName = schemeNameOf(statement.target);
        if (schemeName === null || schemeName === "log") return null;
        const handler = this.#schemes.get(schemeName, workspaceId);
        if (handler === undefined || ("kill" in handler && typeof handler.kill === "function")) return null;
        const edit: EditStatement = {
            op: "edit",
            aside: statement.aside,
            headers: statement.headers,
            target: statement.target,
            lineMarker: statement.lineMarker,
            matcher: statement.matcher,
            body: "",
            position: statement.position,
        };
        this.#scopedEntryEdits.set(statement, edit);
        return edit;
    }

    static #candidateAnchorMarker(matcher: MatcherBody | null): TextLineMarker | null {
        if (matcher === null || matcher.dialect !== "glob" || !matcher.raw.includes("@")) return null;
        const parsed = PlurnkParser.lowerToolCall("plurnk", "read", { path: "x", range: matcher.raw });
        if (parsed.items.length !== 1 || parsed.items[0].kind !== "statement" || parsed.items[0].statement.op !== "read") {
            return null;
        }
        const marker = parsed.items[0].statement.lineMarker;
        return marker !== null && LineAnchors.hasAnchor(marker) ? marker : null;
    }

    static #hasCandidateAnchorPattern(statements: readonly PlurnkStatement[]): boolean {
        return statements.some((statement) => {
            if (isExecution(statement)) return false;
            if (statement.op === "read" || statement.op === "edit" || statement.op === "kill") {
                return statement.lineMarker === null && Dispatcher.#candidateAnchorMarker(statement.matcher) !== null;
            }
            if (statement.op === "copy" || statement.op === "move") {
                return (statement.source.lineMarker === null && Dispatcher.#candidateAnchorMarker(statement.source.matcher) !== null)
                    || (statement.destination.lineMarker === null && Dispatcher.#candidateAnchorMarker(statement.destination.matcher) !== null);
            }
            return false;
        });
    }

    async #hasPublishedAnchor(workspaceId: number, candidate: TextLineMarker): Promise<boolean> {
        const anchors = new Set(candidate.marks.flatMap((mark) => typeof mark === "string" ? [mark.slice(0, 6)] : []));
        if (anchors.size === 0) return false;
        for (const anchor of anchors) {
            if (!LineAnchors.isAnchor(anchor)) return false;
            const rows = await this.#db.engine_workspace_published_anchor_receipts.all<{ op: string; rx: string }>({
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
    }

    static #isSelfSessionSendCandidate(statement: PlurnkStatement): statement is SendStatement {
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
    }

    static #isNonReceiptCompanion(statement: PlurnkStatement): boolean {
        if (isExecution(statement)) return false;
        if (statement.op === "note") return true;
        return statement.op === "kill" && schemeNameOf(statement.target) === "log";
    }

    // {§op-methods-op-dispatch} {§parse-recovery} — when a model supplies an `@hash` line anchor inside `pattern`
    // with no `range` and every `@hash` matches a line anchor published in the workspace, normalize the
    // statement to `range` (`lineMarker`), and when a model targets its own `session://<self>` address on a
    // payload-bearing `send`, normalize to canonical targetless `done` (or targetless `send` when sibling
    // operations or live obligations remain) so execution, `ops://`, and `assistant` replay manifest canonical calls.
    async normalizeAnchorPatterns(
        statements: readonly PlurnkStatement[],
        context: {
            readonly workspaceId: number;
            readonly sessionId?: number;
            readonly loopId?: number;
            readonly origin: WriterTier;
        },
    ): Promise<readonly PlurnkStatement[]> {
        if (context.origin !== "model") {
            return statements;
        }
        const hasAnchorCandidate = Dispatcher.#hasCandidateAnchorPattern(statements);
        const hasSelfSendCandidate =
            context.sessionId !== undefined
            && context.loopId !== undefined
            && statements.some(Dispatcher.#isSelfSessionSendCandidate);
        if (!hasAnchorCandidate && !hasSelfSendCandidate) {
            return statements;
        }
        let changed = false;
        let working: readonly PlurnkStatement[] = statements;
        if (hasSelfSendCandidate && context.sessionId !== undefined && context.loopId !== undefined) {
            let sessionName: string | null = null;
            try {
                sessionName = await SessionName.forId(this.#db, context.sessionId);
            } catch {
                sessionName = null;
            }
            if (sessionName !== null) {
                const matchingIndices = new Set<number>();
                for (const [idx, stmt] of working.entries()) {
                    if (!Dispatcher.#isSelfSessionSendCandidate(stmt)) continue;
                    const resolved = SessionControlAddress.resolve(stmt.target, "send");
                    if (resolved.ok && resolved.authority === sessionName) {
                        matchingIndices.add(idx);
                    }
                }
                if (matchingIndices.size > 0) {
                    const [openRows, held] = await Promise.all([
                        this.#db.engine_open_messages.all<{ key_path: string }>({ loop_id: context.loopId }),
                        this.#db.loop_live_obligations.get<{ streams: 0 | 1; sessions: 0 | 1; messages: 0 | 1 }>({
                            loop_id: context.loopId,
                        }),
                    ]);
                    const noHeldObligations =
                        held !== undefined && held.streams === 0 && held.sessions === 0 && held.messages === 0;
                    changed = true;
                    working = working.map((stmt, idx): PlurnkStatement => {
                        if (!matchingIndices.has(idx) || isExecution(stmt) || stmt.op !== "send") return stmt;
                        const hasSiblingWorkOp = working.some(
                            (other, otherIdx) => otherIdx !== idx && !Dispatcher.#isNonReceiptCompanion(other),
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
            const candidate = Dispatcher.#candidateAnchorMarker(selection.matcher);
            if (candidate === null || !(await this.#hasPublishedAnchor(context.workspaceId, candidate))) {
                return selection;
            }
            changed = true;
            return { ...selection, lineMarker: candidate, matcher: null };
        };
        const out: PlurnkStatement[] = [];
        for (const statement of working) {
            if (!isExecution(statement) && (statement.op === "read" || statement.op === "edit" || statement.op === "kill") && statement.lineMarker === null) {
                const candidate = Dispatcher.#candidateAnchorMarker(statement.matcher);
                if (candidate !== null && await this.#hasPublishedAnchor(context.workspaceId, candidate)) {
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
    }

    async dispatch(context: DispatchContext): Promise<DispatchExecution> {
        const effectiveContext = context.emissionIndex === undefined
            ? {
                ...context,
                statement: (await this.normalizeAnchorPatterns([context.statement], context))[0],
            }
            : context;
        await this.#noticeFilePaths(effectiveContext);
        return this.#dispatch(effectiveContext);
    }

    // {§fs-namespace} Authored operands, once, before internal fan-out: an absolute or home spelling
    // whose canonical address reads differently — the key inside the root, the absolute path beyond it.
    async #noticeFilePaths({ statement, origin, workspaceId, sessionId, loopId }: Pick<DispatchContext, "statement" | "origin" | "workspaceId" | "sessionId" | "loopId">): Promise<void> {
        if (origin !== "model" || isExecution(statement) || TurnDisposition.is(statement) || statement.op === "note") return;
        const targets = statement.op === "copy" || statement.op === "move"
            ? [statement.source.target, statement.destination.target]
            : [statement.target];
        const normalized = targets.flatMap((target) => {
            if (target === null || schemeNameOf(target) !== "file") return [];
            const pathname = FileAddress.pathname(target);
            return typeof pathname === "string" && (pathname.startsWith("/") || Namespace.isHomeRelative(pathname))
                ? [{ target, pathname }] : [];
        });
        if (normalized.length === 0) return;
        const root = await this.#workspaceRoot(workspaceId);
        if (root === null || root === "/") return;
        for (const { target, pathname } of normalized) {
            const key = Namespace.canonicalizeSpelling(pathname, root);
            if (key === null) continue;
            const address = renderTarget({ scheme: null, pathname: key }, root, target);
            if (address === null || address.startsWith("file://") || address === pathname) continue;
            this.#notices.push(workspaceId, sessionId, loopId, {
                source: "scheme:file", kind: "path_normalized", level: "warn",
                directive: "Address the resolved path directly.",
                message: `Path resolved to '${address || "."}'.`,
            });
        }
    }

    async #dispatch(context: DispatchContext, targetsResolved = false): Promise<DispatchExecution> {
        // {§op-methods-op-dispatch}: resolved glob targets cross the same cancellation boundary.
        this.#loopSignal(context.loopId)?.throwIfAborted();
        const rawCtx = this.#buildSchemeCtx(context);
        // {§storage-quota}: run admission (including emergency reclamation) before entering
        // ResourceBindings.using / ContentUse.read so orphaned content can be collected before 507.
        const denial = await this.#admission.admit(context.statement, rawCtx);
        let execution: DispatchExecution;
        if (denial !== null) {
            execution = await this.#recordDenied(context, denial);
        } else {
            const dispatched = await ResourceBindings.using(this.#schemes, rawCtx,
                (ctx) => this.#dispatchAdmitted(context, ctx, targetsResolved));
            if (dispatched.kind === "selection") {
                execution = await this.#dispatchSelection(context, dispatched.selection);
            } else {
                context.onDispatch?.(dispatched.logEntryId);
                // {§proposal} A 202 that proposes (a WAIT parks instead — #isProposal) settles outside
                // ResourceBindings.using so parked proposals and storage tools never hold ContentUse.read.
                if (Dispatcher.#isProposal(context.statement, dispatched.result)) {
                    execution = await this.#settleProposedRow(
                        context,
                        rawCtx,
                        dispatched.result,
                        dispatched.logEntryId,
                        dispatched.settlement,
                    );
                } else {
                    await this.#notifySettled(context, dispatched.logEntryId);
                    execution = Dispatcher.#singleExecution(dispatched.result);
                }
            }
        }
        let { result } = execution;
        const edit = context.statement.op === "edit"
            ? context.statement
            : context.statement.op === "kill" ? this.#scopedEntryEdits.get(context.statement) : undefined;
        if (edit !== undefined) {
            // {§op-methods-op-dispatch} — a proposal's apply result replaces the projected one; the
            // statement's merge facts ride every edit result, whichever route produced it.
            result = this.#resourceMutations.withMergeFacts(edit, result);
            this.#resourceMutations.settleEdit(edit, result);
        }
        if (
            (context.statement.op === "kill"
                || context.statement.op === "move"
                || (context.statement.op === "edit" && (context.statement.body ?? "").length === 0))
            && result.status < 300
        ) {
            await this.#noteStorageDeletion?.({ workspaceId: context.workspaceId });
        }
        return { ...execution, result };
    }

    // {§op-methods-op-dispatch} — the paths a find matched: each catalog item's, never a scope group's.
    static #matchedPaths(results: unknown): string[] {
        const items: unknown[] = Array.isArray(results) ? results : [];
        return items.flatMap((item): string[] => {
            const head: unknown = Array.isArray(item) ? item[0] : undefined;
            return isRecord(head) && !("items" in head) && typeof head.path === "string" ? [head.path] : [];
        });
    }

    static #globTarget(target: ParsedPath | null): boolean {
        if (target === null) return false;
        if (target.kind === "local") return PathSyntax.hasGlob(target.raw);
        // Authority-only session addresses name actors, not their resource trees.
        if (target.scheme === "session" && (target.pathname === "" || target.pathname === "/")) return false;
        return PathSyntax.hasGlob(target.pathname) || PathSyntax.hasGlob(target.hostname ?? "");
    }

    // {§op-methods-op-dispatch} Selection and exact execution share the ordinary owners.
    async #findTargets(survey: FindStatement, ctx: PlurnkSchemeContext): Promise<{ result: DispatchResult } | { targets: ParsedPath[]; matched: number }> {
        const found = await this.#dataRun.run(schemeNameOf(survey.target), survey, ctx);
        if (found.status >= 400) return { result: found };
        const paths = found.status < 300
            ? Dispatcher.#matchedPaths(found.results)
            : [];
        const matched = typeof found.matchingPathCount === "number" ? found.matchingPathCount : paths.length;
        if (survey.lineMarker !== null && matched !== paths.length) {
            throw new InvalidOperationResultError("Unbounded find did not return its complete resource selection.");
        }
        const targets = paths.map((path) => {
            const selected = survey.target?.fragment == null ? path : `${path.split("#")[0]}#${survey.target.fragment}`;
            const target = parsePath(selected);
            if (target === null) throw new InvalidOperationResultError(`find named an unparseable path: ${selected}`);
            return target;
        });
        return { targets, matched };
    }

    async #selectTargets(statement: PlurnkStatement, ctx: PlurnkSchemeContext): Promise<TargetSelection | null> {
        if (statement.op === "copy" || statement.op === "move") {
            if (![statement.source, statement.destination].some(({ target }) => Dispatcher.#globTarget(target))) return null;
            const resolved = { ...statement };
            for (const operand of ["source", "destination"] as const) {
                const selection = statement[operand];
                if (!Dispatcher.#globTarget(selection.target)) continue;
                const found = await this.#findTargets({
                    ...selection, op: "find", matcher: null, lineMarker: { marks: [1, -1] },
                    aside: statement.aside, position: statement.position, body: null,
                }, ctx);
                if ("result" in found) return found;
                if (found.targets.length !== 1) return { result: Dispatcher.#failure("target-cardinality", 400,
                    `${statement.op} ${operand} matched ${found.matched} resources; expected one.`, {},
                    { operand, matchingPathCount: found.matched, recovery: "Name one source and one destination per pair.", retryable: false }) };
                resolved[operand] = { ...selection, target: found.targets[0] };
            }
            return { statements: [resolved] };
        }
        if (!(statement.op === "read" || statement.op === "edit" || statement.op === "kill")) return null;
        if (!Dispatcher.#globTarget(statement.target) || (statement.op === "kill" && schemeNameOf(statement.target) === "log")) return null;
        const found = await this.#findTargets({
            op: "find", aside: statement.aside, target: statement.target, headers: statement.headers,
            matcher: statement.op === "read" ? statement.matcher : null,
            lineMarker: statement.op === "read" ? null : { marks: [1, -1] }, body: null, position: statement.position,
        }, ctx);
        if ("result" in found) return found;
        if (found.targets.length === 0) return { result: Results.assert(statement.op === "read" && statement.matcher !== null
            ? { status: 204, matched: 0, matcher: statement.matcher.raw, detail: `No line under ${statement.target!.raw} matched the pattern.` }
            : { status: 204, detail: `No path matched ${statement.target!.raw}.` }) };
        if (statement.op === "read" && found.matched > found.targets.length) {
            this.#notices.push(ctx.workspaceId, ctx.sessionId, ctx.loopId, {
                source: "engine:dispatcher", kind: "read_fanout_bounded", level: "warn",
                directive: "Narrow the glob or page with find first.",
                message: `read ${statement.target!.raw} matched ${found.matched} paths; the first ${found.targets.length} were selected.`,
            });
        }
        return { statements: found.targets.map((target) => ({ ...statement, target })), fanout: { target: statement.target!.raw, matched: found.matched } };
    }

    async #dispatchSelection(context: DispatchContext, selection: Exclude<TargetSelection, { result: DispatchResult }>): Promise<DispatchExecution> {
        const admitted = selection.statements.slice(0, context.remainingCommands);
        const results: DispatchResult[] = [];
        let rowsWritten = 0;
        for (const [index, statement] of admitted.entries()) {
            const { result } = await this.#dispatch({
                ...context, statement, sequence: context.sequence + rowsWritten,
                ...(selection.fanout === undefined ? {} : { fanout: { ...selection.fanout, index, count: admitted.length } }),
                ...(context.fit === undefined ? {} : { fit: reserved(context.fit, admitted.length - index - 1) }),
            }, true);
            results.push(result);
            rowsWritten += Results.rowsWritten(result);
            if (context.failOnOperationError && result.status >= 400 && !isContextReceipt(result)) break;
        }
        if (results.length === 0) throw new Error("Dispatch requires an admitted operation.");
        return { result: { ...(results.find(({ status }) => status >= 400) ?? results.at(-1)!), rowsWritten },
            commandsExecuted: results.length, commandsOmitted: selection.statements.length - admitted.length };
    }

    // {§op-methods-op-dispatch} Dispatch accounting is core-owned, never a scheme's extension data.
    static #singleExecution(result: SchemeResult): DispatchExecution {
        return { result, commandsExecuted: 1, commandsOmitted: 0 };
    }

    async #recordDenied(context: DispatchContext, denial: DispatchResult): Promise<DispatchExecution> {
        const { statement, workspaceId, sessionId, loopId, turnId, sequence, origin, onDispatch } = context;
        let result = denial;
        if (context.fanout !== undefined) {
            const attrs = isRecord(result.attrs) ? result.attrs : {};
            result = { ...result, attrs: { ...attrs, fanout: context.fanout } };
        }
        const logged = await this.#logWriter.writeDispatchedLog({
            statement,
            emissionIndex: context.emissionIndex,
            result,
            workspaceId,
            sessionId,
            loopId,
            turnId,
            sequence,
            origin,
            curationPlan: null,
            modelCallId: null,
        });
        onDispatch?.(logged.id);
        await this.#notifySettled(context, logged.id);
        return Dispatcher.#singleExecution(logged.result);
    }

    async #dispatchAdmitted(context: DispatchContext, schemeCtx: PlurnkSchemeContext, targetsResolved = false): Promise<
        | { readonly kind: "selection"; readonly selection: Exclude<TargetSelection, { result: DispatchResult }> }
        | { readonly kind: "logged"; readonly result: DispatchResult; readonly logEntryId: number; readonly settlement: AppliedProposalResolution | null }
    > {
        const {
            statement,
            workspaceId,
            sessionId,
            loopId,
            turnId,
            sequence,
            origin,
        } = context;
        const routed = await this.#routeAdmitted(context, schemeCtx, targetsResolved);
        let { result } = routed;
        const { resolved, curationPlan } = routed;
        // Child dispatch runs outside this ResourceBindings.using scope so each target owns its own admission & binding.
        if (resolved !== null) return { kind: "selection", selection: resolved };
        if (result === undefined) throw new Error("Operation dispatch produced neither targets nor a result.");
        result = await this.#fitResult(context, statement, result);
        // {§configuration-repair-path}: decide admission before persisting a proposed row.
        const admission = this.#proposalAdmission(statement, result, workspaceId, origin);
        const { settlement } = admission;
        result = admission.result;
        // {§op-methods-op-dispatch} — a row on behalf of a glob names the statement it came from.
        if (context.fanout !== undefined) {
            const attrs = isRecord(result.attrs) ? result.attrs : {};
            result = { ...result, attrs: { ...attrs, fanout: context.fanout } };
        }
        // Persist log curation for forensics; packet rendering suppresses its
        // successful receipts while the exact state effects remain durable.
        // A running-session READ arms this turn's blocking collect.
        // {§session-loop-lifecycle}
        const logged = await this.#logWriter.writeDispatchedLog({
            statement,
            emissionIndex: context.emissionIndex,
            result,
            workspaceId,
            sessionId,
            loopId,
            turnId,
            sequence,
            origin,
            curationPlan,
            modelCallId: null,
        });
        return { kind: "logged", result: logged.result, logEntryId: logged.id, settlement };
    }

    // {§op-methods-op-dispatch} The operation's owner, by statement: the one handler whose result is the row's,
    // or the target selection a glob resolves to. A scheme handler's exception is the row's 500 ({§scheme-surface}), never a throw.
    async #routeAdmitted(context: DispatchContext, schemeCtx: PlurnkSchemeContext, targetsResolved: boolean): Promise<{
        result: DispatchResult | undefined;
        resolved: Exclude<TargetSelection, { result: DispatchResult }> | null;
        curationPlan: LogCurationPlan | null;
    }> {
        const { statement, workspaceId, sessionId, loopId, turnId, sequence, origin } = context;
        let result: DispatchResult | undefined;
        let resolved: Exclude<TargetSelection, { result: DispatchResult }> | null = null;
        let curationPlan: LogCurationPlan | null = null;
        // {§scheme-surface} Scheme-handler
        // exceptions become the action-entry's outcome (status 500), not a
        // thrown bubble. The log_entry is the durable record; engine never
        // skips it. Logging failures (#writeLog throws) are NOT caught —
        // those are system failures.
        try {
                const killScheme = statement.op === "kill" ? schemeNameOf(statement.target) : null;
                const killRecovery = statement.op === "kill" && statement.target !== null
                    ? `mcp({ server: "plurnk", tool: "kill", arguments: { path: ${JSON.stringify(statement.target.raw)} } })`
                    : undefined;
                const killUnsupported = statement.op === "kill"
                    && killScheme !== null
                    && killScheme !== "http"
                    && killScheme !== "https"
                    && killScheme !== "ws"
                    && killScheme !== "wss"
                    && this.#schemes.get(killScheme, workspaceId) !== undefined
                    ? statement.headers !== null
                        ? Dispatcher.#failure("headers-unsupported", 400, `kill on '${killScheme}' does not accept headers.`, {}, { scheme: killScheme, operation: "kill", ...(killRecovery === undefined ? {} : { recovery: killRecovery }), retryable: false })
                        : statement.remote !== null
                            ? Dispatcher.#failure("remote-unsupported", 400, `kill on '${killScheme}' does not accept remote.`, {}, { scheme: killScheme, operation: "kill", ...(killRecovery === undefined ? {} : { recovery: killRecovery }), retryable: false })
                            : null
                    : null;
                const selection = killUnsupported !== null || targetsResolved ? null : await this.#selectTargets(statement, schemeCtx);
                if (killUnsupported !== null) {
                    result = killUnsupported;
                } else if (selection !== null && !("result" in selection)) {
                    resolved = selection;
                } else if (selection !== null) {
                    result = selection.result;
                } else if (statement.op === "edit") {
                    result = await this.#resourceMutations.edit(statement, schemeCtx, context.editSequence);
                } else if (statement.op === "done" || statement.op === "fail" || (statement.op === "send" && statement.target === null)) {
                    result = await this.#respond(statement, schemeCtx, loopId);
                } else if (statement.op === "note") {
                    await Turn.recordSource(this.#db, turnId, "note", statement.body ?? "", { sequence });
                    const coordinate = await this.#db.engine_loop_turn_seqs.get<{ loop_seq: number; turn_seq: number }>({ loop_id: loopId, turn_id: turnId });
                    if (coordinate === undefined) throw new Error(`note has no turn coordinate for ${turnId}`);
                    const sessionName = await SessionName.forId(this.#db, sessionId);
                    result = { status: 200, resource: renderAddress({ scheme: "note", authority: sessionName, pathname: `/${coordinate.loop_seq}/${coordinate.turn_seq}/${sequence}` }) };
                } else if (TurnDisposition.is(statement)) {
                    // {§op-shapes} — wait is the park; whatever it names is its label in the
                    // row, never a selected waker; arrivals or its duration end the park.
                    result = await this.#disposition.handle({ sessionId, loopId, turnId, origin }, statement);
                } else if (
                    statement.op === "kill" && schemeNameOf(statement.target) === "log"
                ) {
                    const curation = await this.#runLogCuration(
                        statement,
                        schemeCtx,
                        context.logSelectionMaxId,
                    );
                    result = curation.result;
                    curationPlan = curation.plan;
                } else if (statement.op === "fork" || statement.op === "work") {
                    result = await this.#sessionControl.handleSessionControl(statement, schemeCtx);
                } else if (statement.op === "copy") {
                    result = await this.#resourceMutations.handleCopy(statement, schemeCtx);
                } else if (statement.op === "move") {
                    result = await this.#resourceMutations.handleMove(statement, schemeCtx);
                } else if (statement.op === "kill" && this.#scopedEntryEdit(statement, workspaceId) !== null) {
                    result = await this.#resourceMutations.edit(this.#scopedEntryEdits.get(statement)!, schemeCtx, context.editSequence);
                } else if (statement.op === "kill") {
                    result = await this.#kill.handleKill(statement, schemeCtx);
                } else if (isExecution(statement)) {
                    result = await this.#dataRun.run("exec", statement, schemeCtx);
                } else {
                    result = await this.#dataRun.run(schemeNameOf(statement.target), statement, schemeCtx); // {§op-methods-op-dispatch}
                }
            } catch (err) { // a scheme exception becomes the op's 500 outcome — {§scheme-surface}
                if (err instanceof InvalidOperationResultError) throw err;
                if (err instanceof OperationFailureError) {
                    result = err.result;
                } else if (err instanceof ConfigurationError) {
                    result = Results.configurationFailure(err);
                } else {
                    const scheme = schemeNameOf(primaryTargetOf(statement));
                    console.error(`Scheme '${scheme ?? "unknown"}' ${statement.op} threw outside its operation result contract:`, err);
                    result = Dispatcher.#failure(
                        "scheme-handler-threw",
                        500,
                        `The '${scheme ?? "unknown"}' scheme did not produce a result for ${statement.op}.`,
                        {},
                        {
                            stage: "scheme-dispatch",
                            scheme,
                            operation: statement.op,
                        },
                    );
                }
            }
        return { result, resolved, curationPlan };
    }

    // {§configuration-repair-path} {§proposal-disposition} Whether a proposal settles itself under the effect
    // policy, decided before its row is persisted: an execution or a runtime-scheme send must declare its effect, the
    // runtime actor never grants itself authority, and a policy the configuration cannot read is the row's failure.
    #proposalAdmission(statement: PlurnkStatement, result: DispatchResult, workspaceId: number, origin: DispatchContext["origin"]): { settlement: AppliedProposalResolution | null; result: DispatchResult } {
        let settlement: AppliedProposalResolution | null = null;
        if (Dispatcher.#isProposal(statement, result)) {
            const effect = isRecord(result.attrs) ? result.attrs.effect : undefined;
            const mustDeclareEffect = isExecution(statement) || (statement.op === "send"
                && this.#schemes.isRuntimeScheme(schemeNameOf(statement.target) ?? "", workspaceId));
            if (mustDeclareEffect || effect !== undefined) {
                if (!EffectPolicy.isEffect(effect)) {
                    throw new InvalidOperationResultError("Execution proposal omitted its canonical effect fact.");
                }
                // {§proposal-disposition}: the runtime cannot grant itself effect authority.
                try {
                    const policy = EffectPolicy.decide(effect);
                    if (policy === "reject") {
                        settlement = { decision: "reject", outcome: "policy_veto" };
                    } else if (policy === "accept" && (origin !== "_plurnk" || effect !== "host")) {
                        settlement = { decision: "accept" };
                    }
                } catch (cause) {
                    if (!(cause instanceof ConfigurationError)) throw cause;
                    result = Results.configurationFailure(cause);
                }
            }
        }
        return { settlement, result };
    }

    async #settleAppliedProposal(
        context: DispatchContext,
        schemeCtx: PlurnkSchemeContext,
        result: DispatchResult,
        resolution: AppliedProposalResolution,
        logEntryId: number,
    ): Promise<DispatchExecution> {
        const { statement, workspaceId, sessionId, loopId, turnId } = context;
        const initialSettlement = await this.#applyProposal(context, schemeCtx, result, resolution, logEntryId);
        const runSettle = (ctx: PlurnkSchemeContext) => this.#resourceMutations.settleProposal({
            statement,
            result,
            settlement: initialSettlement,
            ctx,
            ids: { workspaceId, sessionId, loopId, turnId, logEntryId, writer: schemeCtx.writer },
        });
        const effective = statement.op === "move"
            ? await ResourceBindings.using(this.#schemes, schemeCtx, runSettle)
            : await runSettle(schemeCtx);
        const post = await this.#proposals.applyResolution(logEntryId, effective);
        await this.#notifySettled(context, logEntryId);
        return Dispatcher.#singleExecution(post);
    }

    // Proposal lifecycle (SPEC.md {§engine-rails} + {§methods}; {§proposal}). A
    // side-effecting op that returned 202 was written state='proposed'; an effect-policy settlement applies at once,
    // otherwise dispatch PAUSES on a per-entry waiter until resolution arrives via Engine.resolveProposal (a client
    // resume, core-owned disposition, or timeout). The post-resolution status replaces 202 in the result the caller
    // sees, so runTurn never branches on a pending state.
    async #settleProposedRow(context: DispatchContext, schemeCtx: PlurnkSchemeContext, result: DispatchResult, logEntryId: number, settlement: AppliedProposalResolution | null): Promise<DispatchExecution> {
        const { loopId } = context;
        if (settlement !== null) {
            await this.#proposals.recordDecision(logEntryId, settlement);
            return this.#settleAppliedProposal(context, schemeCtx, result, settlement, logEntryId);
        }
        // Register the resolution waiter SYNCHRONOUSLY before any await
        // yields. A same-tick resolveProposal() (e.g. from a test that
        // awaits the onDispatch callback and immediately resolves) must
        // find the waiter registered — adding an await between insert
        // and waiter-registration would open a race window.
        // Core derives one validated projection from the durable row for both
        // this live event and reconnect discovery ({§proposal-projection}). Its
        // disposition is also the one automatic settlement decision: policy is
        // not an observer and cannot silently degrade into client ownership.
        let resolutionPromise: Promise<AppliedProposalResolution>;
        try {
            resolutionPromise = this.#proposals.awaitResolution(logEntryId, this.#loopSignal(loopId));
            await this.#proposals.preparePending(logEntryId);
        } catch (cause) {
            await this.#proposals.failPreparation(logEntryId, cause);
            await this.#notifySettled(context, logEntryId);
            throw cause;
        }
        const resolution = await resolutionPromise;
        // Run the scheme's applyResolution hook on accept (writes the
        // file, spawns the process, etc.). Its operation result is
        // preserved: an apply failure keeps its original status and
        // Problem Details instead of masquerading as a client rejection.
        return this.#settleAppliedProposal(context, schemeCtx, result, resolution, logEntryId);
    }

    // {§proposal} {§session-causal-admission} Resume a proposed row whose decision arrived after a
    // graceful daemon restart, running under the same resource-binding and edit-merge scope as live dispatch.
    async settleRehydratedProposal(
        context: DispatchContext,
        originalResult: DispatchResult,
        logEntryId: number,
        resolution: AppliedProposalResolution,
    ): Promise<DispatchExecution> {
        const { statement } = context;
        const execution = await this.#settleAppliedProposal(
            context,
            this.#buildSchemeCtx(context),
            originalResult,
            resolution,
            logEntryId,
        );
        let { result } = execution;
        const edit = statement.op === "edit"
            ? statement
            : statement.op === "kill" ? this.#scopedEntryEdits.get(statement) : undefined;
        if (edit !== undefined) {
            result = this.#resourceMutations.withMergeFacts(edit, result);
            this.#resourceMutations.settleEdit(edit, result);
        }
        if (
            (statement.op === "kill"
                || statement.op === "move"
                || (statement.op === "edit" && (statement.body ?? "").length === 0))
            && result.status < 300
        ) {
            await this.#noteStorageDeletion?.({ workspaceId: context.workspaceId });
        }
        return { ...execution, result };
    }

    // {§tokenomics} — a result the model asked for arrives whole when it fits the remaining budget;
    // otherwise the row is its size and address — a READ of lines above the longest prefix of them that
    // fits — and the result stays where it was read from.
    async #fitResult(context: DispatchContext, statement: PlurnkStatement, result: DispatchResult): Promise<DispatchResult> {
        if (context.fit === undefined || (statement.op !== "read" && statement.op !== "find")) return result;
        if (result.status >= 300 || typeof result.content !== "string" || result.content.length === 0) return result;
        const remaining = await context.fit.remaining();
        if (remaining === null) return result;
        const tokens = await this.#rowTokens(context, statement, result);
        if (tokens <= remaining) return result;
        const range = result.range === undefined ? undefined : Validator.assertRangeExtent(result.range);
        const size = resultSize({ range, content: result.content });
        const retained = statement.op === "read"
            ? { content: null, mimetype: null, channel: result.channel ?? null, ...(range === undefined ? {} : { range }) }
            : { ...(range === undefined ? {} : { range }), ...Object.fromEntries(["matchingPathCount", "matchLocationCount", "itemsWeightTotal"].flatMap((key) => key in result ? [[key, result[key]]] : [])) };
        const isWholeFileMarker = statement.lineMarker !== null
            && statement.lineMarker.marks.length === 2
            && statement.lineMarker.marks[0] === 1
            && statement.lineMarker.marks[1] === -1;
        const scoped = (statement.lineMarker !== null && !isWholeFileMarker) || statement.matcher !== null;
        const receipt = (delivered: number): DispatchResult => unfitResult(retained, size, tokens, remaining, statement.op, delivered, scoped);
        if (statement.op !== "read" || size.unit !== "line") return receipt(0);
        const whole: DispatchResult & { readonly content: string } = { ...result, content: result.content };
        const withPrefix = (count: number): DispatchResult => {
            const prefix = resultPrefix(whole, count);
            const carried = Object.fromEntries(["content", "mimetype", "startLine", "lineAnchors", "lineNumberWidth", "lineOrdinals", "matches", "range"]
                .flatMap((key) => prefix[key] === undefined ? [] : [[key, prefix[key]]]));
            return { ...receipt(count), ...carried };
        };
        // The longest prefix whose row, in its receipt shape, fits: the whole is known not to.
        let fits = 0;
        let bound = TextCoordinates.logicalLines(whole.content).length - 1;
        while (fits < bound) {
            const probe = Math.ceil((fits + bound) / 2);
            if (await this.#rowTokens(context, statement, withPrefix(probe)) <= remaining) fits = probe;
            else bound = probe - 1;
        }
        return fits === 0 ? receipt(0) : withPrefix(fits);
    }

    // The tokens the row would charge the packet, rendered as the log renders it ({§tokenomics}).
    async #rowTokens({ workspaceId, sessionId, loopId, turnId, sequence, origin }: DispatchContext, statement: PlurnkStatement, result: DispatchResult): Promise<number> {
        const record = await this.#logWriter.record({ statement, result, workspaceId, sessionId, loopId, turnId, sequence, origin, curationPlan: null, modelCallId: null });
        const seqs = await this.#db.engine_loop_turn_seqs.get<{ loop_seq: number; turn_seq: number }>({ loop_id: loopId, turn_id: turnId });
        if (seqs === undefined) throw new Error(`Dispatcher.#rowTokens: loop_turn_seqs returned no row for loop=${loopId} turn=${turnId}`);
        const row: StoredLogRow = {
            ...record, id: null, loop_seq: seqs.loop_seq, turn_seq: seqs.turn_seq,
            folded: LogVisibility.serialize(LogVisibility.OPEN), producer: origin === "model" ? "model" : "_plurnk",
        };
        return PacketWire.rowTokens(PacketWire.entryView(row), this.#weighContent, { projectRoot: await this.#workspaceRoot(workspaceId) });
    }

    async #notifySettled(context: DispatchContext, logEntryId: number): Promise<void> {
        await context.onSettled?.(logEntryId);
        await this.#notify.operationSettledNotify?.(context.workspaceId, logEntryId);
    }

    // {§session-initialization-entry} Whether a survey selects anything: its FIND run through the scheme context and
    // owner its dispatch would use, writing no row. An exact-target 404 selects nothing and is omitted; any other
    // refusal counts as selecting so its dispatch reports it.
    async selects(survey: FindStatement, ids: { workspaceId: number; sessionId: number; loopId: number; turnId: number; origin: WriterTier }): Promise<boolean> {
        const found = await ResourceBindings.using(this.#schemes, this.#buildSchemeCtx(ids),
            (ctx) => this.#dataRun.run(schemeNameOf(survey.target), survey, ctx));
        if (found.status === 404) return false;
        return found.status >= 300 || !Array.isArray(found.results) || found.results.length > 0;
    }

    readClientEntry(context: {
        target: ParsedPath;
        workspaceId: number;
        sessionId: number;
    }): Promise<ClientEntryAcquisition | null> {
        return this.#entries.readClientEntry(context);
    }

    findClientEntries(context: {
        statement: FindStatement;
        workspaceId: number;
        sessionId: number;
    }): Promise<DispatchResult> {
        const { statement, workspaceId, sessionId } = context;
        return ResourceBindings.using(
            this.#schemes,
            this.#buildSchemeCtx({ workspaceId, sessionId, loopId: 0, turnId: 0, origin: "client" }),
            (ctx) => this.#dataRun.run(schemeNameOf(statement.target), statement, ctx),
        );
    }

    bindEntryAddress(
        target: ParsedPath,
        ctx: PlurnkSchemeContext,
    ): Promise<PreparedRepresentation | null> {
        return this.#entries.bindEntryAddress(target, ctx);
    }

    readExecSource(statement: ReadStatement, ctx: PlurnkSchemeContext): Promise<ExecSource> {
        return this.#entries.readExecSource(statement, ctx);
    }

    // The one place per-dispatch coordinates are built. Functionality resolves by workspace
    // ({§actor-boundary}); consumers read the built PlurnkSchemeContext
    // and never re-derive.
    #buildSchemeCtx(ids: {
        workspaceId: number; sessionId: number; loopId: number; turnId: number; sequence?: number; origin: WriterTier;
        client?: { readonly contextSessionId: number | null };
    }): PlurnkSchemeContext {
        const { workspaceId, sessionId, loopId, turnId, sequence, origin, client } = ids;
        const context: PlurnkSchemeContext = {
            db: this.#db,
            workspaceId, sessionId, loopId, turnId,
            ...(sequence === undefined ? {} : { sequence }),
            writer: origin,
            ...(client === undefined ? {} : { client }),
            resources: { capture: (targets) => ResourceBindings.using(this.#schemes, context,
                (bound) => this.#resourceSelector.capture(targets, bound)) },
            replyToMessage: (statement) => this.#respond(statement, context, loopId),
            signal: this.#loopSignal(loopId),
            streamEventNotify: this.#notify.streamEventNotify,
            wakeSessionNotify: this.#notify.wakeSessionNotify,
            injectSession: this.#notify.injectSession,
            mimetypes: this.#mimetypes,
            weigh: this.#weighContent,
            // {§exec-stream} — a runtime scheme's default channel is its own (stdout), never the
            // catalog fallback `body`; resolved through the same registry the writable gate reads.
            defaultChannelFor: (scheme) => this.#schemes.defaultChannelFor(scheme, context.workspaceId),
            settleDerivations: () => this.#settleDerivations(context),
            pushNotice: (notice) => this.#notices.push(workspaceId, sessionId, loopId, notice),
            // {§membership-auto-add} — the model's reads reach the untracked universe and admit what they read.
            ...(origin === "model" && this.#notify.admitMembers !== undefined && AmbientMembers.enabled() ? {
                ambientMembers: AmbientMembers.seam({
                    db: this.#db, workspaceId, signal: this.#loopSignal(loopId), mimetypes: this.#mimetypes,
                    admit: (files) => this.#notify.admitMembers!({ workspaceId, sessionId }, files),
                    notice: (notice) => this.#notices.push(workspaceId, sessionId, loopId, notice),
                }),
            } : {}),
            requestInteraction: (request, signal = this.#loopSignal(loopId), entryId) => this.#interactions.request(
                request,
                { workspaceId, sessionId, loopId, turnId, ...(entryId === undefined ? {} : { entryId }) },
                signal,
            ),
            referenceVisibility: () => this.#admission.referenceVisibility(context),
            executors: this.#executors(),
        };
        return context;
    }

    referenceVisibility(ctx: PlurnkSchemeContext): Promise<(pathname: string) => boolean> {
        return this.#admission.referenceVisibility(ctx);
    }

    writeEmissionAttempt(params: {
        verbatim: string; sessionId: number; loopId: number; turnId: number; sequence: number;
        modelCallId: number;
    }): Promise<number> {
        return this.#turnSources.writeEmissionAttempt(params);
    }

    writeEmission(params: {
        content: string; sessionName: string; loopSeq: number; turnSeq: number;
        sessionId: number; loopId: number; turnId: number; sequence: number;
    }): Promise<number> {
        return this.#turnSources.writeEmission(params);
    }

    prepareBarePrompt(
        context: Pick<DispatchContext, "workspaceId" | "sessionId" | "loopId" | "turnId" | "sequence" | "origin"> & { statement: BareStatement },
    ): Promise<{ prompt: string } | { result: DispatchResult }> {
        return this.#turnSources.prepareBarePrompt(context);
    }

    recordBareResult(
        context: Omit<DispatchContext, "statement"> & { statement: BareStatement },
        result: DispatchResult,
        modelCallId: number | null,
    ): Promise<DispatchResult> {
        return this.#turnSources.recordBareResult(context, result, modelCallId);
    }


    // {§message-completion}: message content is literal; only its header selects a destination.
    async #respond(statement: SendStatement | DoneStatement | FailStatement, schemeCtx: PlurnkSchemeContext, loopId: number): Promise<DispatchResult> {
        if (statement.op === "send" && typeof statement.actor === "string" && statement.actor.length > 0) {
            if (schemeCtx.writer === "model") {
                return Dispatcher.#failure(
                    "actor-not-allowed",
                    403,
                    "Model sessions speak only as their own session; actor is not permitted.",
                    {},
                    { operation: "send", retryable: false },
                );
            }
            return Dispatcher.#failure(
                "actor-unsupported",
                400,
                "send with actor requires a pathless session://<name> target.",
                {},
                { operation: "send", retryable: false },
            );
        }
        if (statement.op === "send" && (typeof statement.reply === "boolean" || typeof statement.wake === "boolean")) {
            return Dispatcher.#failure(
                "reply-options-unsupported",
                400,
                "send with reply or wake requires a pathless session://<name> target.",
                {},
                { operation: "send", retryable: false },
            );
        }
        if (statement.op === "send" && statement.headers !== null) {
            return Dispatcher.#failure(
                "headers-unsupported", 400, "send without an http(s):// target does not accept headers.", {},
                { operation: "send", retryable: false },
            );
        }
        const completion = statement.op === "done" ? 200 : statement.op === "fail" ? 499 : null;
        const target = statement.target;
        let repliedTo: string[];
        let speechOnly = false;
        if (target === null) {
            const openRows = await this.#db.engine_open_messages.all<{ key_path: string }>({ loop_id: loopId });
            if (openRows.length > 1) {
                const addresses = openRows.map((row) => row.key_path);
                return Dispatcher.#failure(
                    "send-target-required",
                    400,
                    `${statement.op} has no target and ${addresses.length} messages are open (${addresses.join(", ")}).`,
                    {},
                    {
                        recovery: `Name the target message: mcp({ server: "plurnk", tool: "${statement.op}", arguments: { target: "${addresses[0]}", text: "..." } }).`,
                        retryable: true,
                    },
                );
            }
            const open = openRows[0];
            // {§message-completion} — with none open, an untargeted reply addresses the loop's most recent published
            // message unless multiple distinct sender principals require an explicit target.
            if (open !== undefined) {
                repliedTo = [open.key_path];
            } else {
                const publishedRows = await this.#db.message_latest_published.all<{
                    key_path: string;
                    source: string | null;
                    completion_status: number | null;
                }>({ loop_id: loopId });
                const hasPayload = (statement.body !== null && statement.body.raw.trim().length > 0)
                    || (statement.attachments !== null && statement.attachments.length > 0);
                if (publishedRows.length === 0) {
                    if (!hasPayload && statement.op === "done") {
                        repliedTo = [];
                        speechOnly = true;
                    } else {
                        return Dispatcher.#failure(
                            "send-target-required", 400, `${statement.op} has no recipient and its loop has no published message.`, {},
                            { recovery: "Name a recipient address.", retryable: false },
                        );
                    }
                } else {
                    const senderPrincipal = (source: string | null): string =>
                        source === null ? "" : source.replace(/\/messages\/[^/?#]+$/u, "");
                    const principals = new Set(publishedRows.map((row) => senderPrincipal(row.source)));
                    if (publishedRows.length > 1 && principals.size > 1) {
                        if (!hasPayload) {
                            repliedTo = [];
                            speechOnly = true;
                        } else {
                            const addresses = publishedRows.toReversed().map((row) => row.key_path);
                            return Dispatcher.#failure(
                                "send-target-required",
                                400,
                                `${statement.op} has no target and its loop has ${addresses.length} published messages from multiple senders (${addresses.join(", ")}).`,
                                {},
                                {
                                    recovery: `Name the target message: mcp({ server: "plurnk", tool: "${statement.op}", arguments: { target: "${publishedRows[0].key_path}", text: "..." } }).`,
                                    retryable: true,
                                },
                            );
                        }
                    } else {
                        const latest = publishedRows[0];
                        repliedTo = [latest.key_path];
                        speechOnly = !(statement.op === "done" && latest.completion_status === 499);
                    }
                }
            }
        } else {
            const members = targetMembers(target);
            const resolvedKeys: string[] = [];
            for (const member of members) {
                const message = await this.#db.message_source_by_address.get<{ key_path: string }>({
                    workspace_id: schemeCtx.workspaceId, path: member.raw,
                });
                if (message === undefined) return Dispatcher.#failure(
                    "message-not-found", 404, `No accepted message exists at ${member.raw}.`, {}, { retryable: false },
                );
                resolvedKeys.push(message.key_path);
            }
            repliedTo = [...new Set(resolvedKeys)];
        }
        const captured = await MessageAttachments.capture(statement.attachments, schemeCtx.resources!, "message:reply");
        if ("failure" in captured) return captured.failure;
        return { status: 200, repliedTo,
            ...(completion === null || speechOnly ? {} : { completion }),
            ...(captured.attachments.length === 0 ? {} : { attachments: MessageAttachments.receipts(captured.attachments) }) };
    }

    async settleProgram(
        ctx: { workspaceId: number; sessionId: number; loopId: number; turnId: number; origin: WriterTier },
        waits: readonly DispositionStatement[],
        completionAllowed: boolean,
        flushPassive?: () => Promise<void>,
    ): Promise<number> {
        const result = await this.#disposition.settle(ctx, waits, completionAllowed, flushPassive);
        if (typeof result.detail === "string") this.#notices.push(ctx.workspaceId, ctx.sessionId, ctx.loopId, {
            source: "engine:turn", kind: "results_pending", level: "info", message: result.detail,
        });
        return result.status;
    }

    // {§loop-completion}: judge observation boundaries after the whole program settles.
    async #pendingSet(sessionId: number, turnId: number, loopId: number): Promise<CompletionEvidence> {
        const pending: CompletionEvidence["pending"] = [];
        // {§loop-completion} — all held work shares one durable projection.
        const held = await this.#db.loop_live_obligations.get<{ streams: 0 | 1; sessions: 0 | 1; messages: 0 | 1 }>({ loop_id: loopId });
        if (held === undefined) throw new Error(`loop ${loopId} does not exist`);
        if (held.streams === 1) pending.push("streams");
        if (held.sessions === 1) pending.push("sessions");
        if (held.messages === 1) pending.push("messages");
        const boundaries = await this.#nextPacketBoundaries(sessionId, turnId);
        const nonKillOps = boundaries.operations.filter(({ op }) => op !== "kill");
        const turnStreams = new Set(
            nonKillOps.map(({ stream }) => stream).filter((stream): stream is string => typeof stream === "string"),
        );
        const priorStreamCompletions = boundaries.streamTerminations.filter(
            ({ uri }) => uri === undefined || !turnStreams.has(uri),
        ).length;
        const unreadReceipts = nonKillOps.length + priorStreamCompletions + boundaries.childTerminationCount;
        const receipts = [...new Set(nonKillOps.map((row) => LogEntryProjection.leaf(row)))];
        if (boundaries.streamTerminations.length > 0) receipts.push("stream completion");
        if (receipts.length > 0) pending.push("receipts");
        // A failed stream result is still owed to the model before ordinary completion.
        if (boundaries.streamTerminations.some(({ closeStatus }) => closeStatus >= 400)) pending.push("failed-stream-results");
        if (boundaries.childTerminations) pending.push("session-results");
        return { pending, receipts, unreadReceipts };
    }

    // {§loop-completion}: completion and an empty wait use the same execution evidence.
    async #nextPacketBoundaries(sessionId: number, turnId: number): Promise<PacketBoundaries> {
        const [turnBoundaries, streamTerminations, childTerminationCount] = await Promise.all([
            this.#db.engine_turn_packet_boundaries.all<{ op: string; tx: string | null; stream: string | null }>({ turn_id: turnId }),
            this.#db.engine_session_undelivered_stream_terms
                .all<{ subscriptionId: number; closeStatus: number; scheme: string; authority: string; pathname: string }>({ session_id: sessionId }),
            this.#db.engine_session_undelivered_child_count
                .get<{ count: number }>({ session_id: sessionId }),
        ]);
        const childCount = childTerminationCount?.count ?? 0;
        return {
            operations: turnBoundaries,
            streamTerminations: streamTerminations.map(({ closeStatus, scheme, authority, pathname }) => ({
                closeStatus,
                uri: renderAddress({ scheme, authority, pathname }),
            })),
            childTerminations: childCount > 0,
            childTerminationCount: childCount,
        };
    }

    // {§loop-completion}: fresh failures precede automatic parking and completion.
    async #unobservedFailureCount(turnId: number): Promise<number> {
        const row = await this.#db.engine_turn_failure_count.get<{ count: number }>({ turn_id: turnId });
        return row!.count;
    }

    // {§loop-completion}: retrievals land next turn; only held work permits parking.
    async hasLiveWork(loopId: number): Promise<boolean> {
        const held = await this.#db.loop_live_obligations.get<{ streams: 0 | 1; sessions: 0 | 1; messages: 0 | 1 }>({ loop_id: loopId });
        return held !== undefined && (held.streams === 1 || held.sessions === 1 || held.messages === 1);
    }

    // {§session-wait-timing} {§loop-completion}: closed streams or concluded children/replies whose
    // terminal output has not yet been materialized into the session log.
    async hasPendingCompletions(sessionId: number): Promise<boolean> {
        const row = await this.#db.engine_session_has_pending_completions.get<{ pending: 1 }>({ session_id: sessionId });
        return row !== undefined;
    }

    async #runLogCuration(
        statement: KillStatement,
        ctx: PlurnkSchemeContext,
        admittedMaxId: number | undefined,
    ): Promise<LogCurationOutcome> {
        const addressedScheme = schemeNameOf(statement.target);
        if (addressedScheme !== null && addressedScheme !== "log") {
            return {
                result: Dispatcher.#failure(
                    "operation-not-implemented",
                    501,
                    `Scheme '${addressedScheme}' does not implement ${statement.op}.`,
                    {},
                    {
                        scheme: addressedScheme,
                        operation: statement.op,
                        retryable: false,
                    },
                ),
                plan: null,
            };
        }
        const registered = this.#schemes.get("log");
        const handler = registered !== undefined && Dispatcher.#curates(registered) ? registered : undefined;
        const manifest = this.#schemes.manifestFor("log");
        if (handler === undefined || manifest === undefined) {
            throw new Error("the core log curation owner is not registered");
        }
        const maxId = admittedMaxId ?? (await this.#db.engine_log_selection_high_water.get<{ max_id: number }>({
            session_id: ctx.sessionId,
        }))?.max_id;
        if (maxId === undefined) {
            throw new Error(`log selection boundary could not be resolved for session ${ctx.sessionId}`);
        }
        const schemeCtx = new SchemeCtxImpl(ctx, "log", manifest, this.#liveSubscriptions, { });
        const outcome = await handler.curate(statement, schemeCtx, maxId);
        return { result: Results.assert(outcome.result), plan: outcome.plan };
    }

    // {§proposal}/{§send} — native dispositions park; other 202 results propose.
    // {§proposal} — an accepted proposal runs its scheme's effect; an accepted admission
    // ({§membership-auto-add}) admits the files the read reached and runs that read or find again, and the
    // operation's own result is what the row records.
    async #applyProposal(
        context: DispatchContext, schemeCtx: PlurnkSchemeContext, result: DispatchResult, resolution: AppliedProposalResolution, logEntryId: number,
    ): Promise<ProposalSettlement> {
        const { statement, workspaceId, sessionId, loopId, turnId } = context;
        const admission = AmbientMembers.admissionOf(result);
        if (admission === null || (statement.op !== "read" && statement.op !== "find")) {
            return this.#proposals.sessionApply(statement, result, resolution, { workspaceId, sessionId, loopId, turnId, logEntryId, writer: schemeCtx.writer, resources: schemeCtx.resources });
        }
        if (resolution.decision !== "accept") return { resolution };
        return ResourceBindings.using(this.#schemes, schemeCtx, async (boundCtx) => {
            // What the members scope refuses stays unadmitted, and the operation run again misses it as a non-member.
            if (boundCtx.ambientMembers !== undefined) await boundCtx.ambientMembers.admit(admission);
            const rerun = await this.#fitResult(context, statement, await this.#dataRun.run(schemeNameOf(statement.target), statement, boundCtx));
            // {§proposal-projection} — the accepted row is composed from `resolution.result`: the operation's own
            // payload rides there, and a failed run again is the applied result as it stands.
            const { status: _status, problem: _problem, error: _error, ...payload } = rerun as Record<string, unknown>;
            return { resolution: { ...resolution, result: payload }, applied: rerun };
        });
    }

    static #isProposal(statement: PlurnkStatement, result: DispatchResult): boolean {
        if (result.status !== 202) return false;
        return !TurnDisposition.is(statement);
    }

    // Normalize a parsed target for log storage. Bare paths and `file:///...`
    // inputs collapse to scheme=null in log target metadata because both render
    // as bare paths. Addressable file entries separately persist under the
    // reserved `file` identity scheme ({§db-migrations}).
    #extractTarget(path: ParsedPath | null, workspaceId: number): {
        scheme: string | null; username: string | null; password: string | null;
        hostname: string | null; port: number | null; pathname: string | null;
        query: string | null; fragment: string | null;
    } {
        if (path === null) return { scheme: null, username: null, password: null, hostname: null, port: null, pathname: null, query: null, fragment: null };
        // `local` (bare path) carries no URL parts — store the raw text as the pathname for the log record, scheme=null.
        if (path.kind === "local") return { scheme: null, username: null, password: null, hostname: null, port: null, pathname: PathSyntax.decodeParens(path.raw), query: null, fragment: path.fragment ?? null }; // {§path-syntax} {§op-shapes}
        if (path.scheme === "file") {
            const pathname = FileAddress.pathname(path);
            // An invalid URL has no resolved identity; retain the refused input alongside its failure.
            if (typeof pathname !== "string") return { ...path };
            return { scheme: null, username: null, password: null, hostname: null, port: null, pathname, query: null, fragment: path.fragment };
        }
        const scheme = path.scheme;
        // The registered scheme owns authority disposition. Namespace authority
        // is path syntax; resource and owner authorities remain explicit in the
        // durable operation evidence.
        const routedScheme = schemeNameOf(path);
        const manifest = routedScheme === null
            ? undefined
            : this.#schemes.manifestAt(routedScheme, path, workspaceId);
        const foldNs = scheme !== null
            && manifest !== undefined
            && (manifest.authority ?? "namespace") === "namespace";
        return {
            scheme, username: path.username, password: path.password,
            hostname: foldNs ? null : path.hostname, port: foldNs ? null : path.port,
            pathname: PathSyntax.decodeParens(foldNs ? foldAuthorityIntoPath(path.hostname, path.pathname) : path.pathname), // {§path-syntax}
            query: path.query, fragment: path.fragment,
        };
    }

    #signalToJson(signal: unknown): string | null {
        if (signal === null || signal === undefined) return null;
        return JSON.stringify(signal);
    }
}
