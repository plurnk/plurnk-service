import StoredPacket, { type PacketAttachment, type RequestPacket } from "../packet/StoredPacket.ts";
import NativeContent from "../schemes/NativeContent.ts";
import { parsePath } from "@plurnk/plurnk-parser";
import {
    PathSyntax,
    UNKNOWN_POSITION,
    isRecord,
    type ApplicationGauge,
    type BareStatement,
    type ExteriorActorProfile,
    type FindStatement,
    type Notice,
    type PlurnkStatement,
    type ReadStatement,
} from "@plurnk/plurnk-contracts";
import { Knob } from "@plurnk/plurnk-meta";
import { aggregateProviderAccounting, ProviderError, type InferenceLaneHandoff, type InferenceLaneLease, type InferenceLaneQueueState, type Provider, type ProviderCallAttribution, type ProviderCallKind, type ProviderRequestCapacity } from "@plurnk/plurnk-providers";

// {§turn-source-resources} {§turn-source-resources}: source text and its durable turn coordinates.
export type AdmittedTextSource = { readonly content: string; readonly sessionName: string; readonly loopSeq: number; readonly turnSeq: number };
import type SchemeRegistry from "../schemes/SchemeRegistry.ts";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import type { Db } from "../sql/Db.ts";
import GitMembership from "../schemes/git-membership.ts";
import { acceptedKinds } from "../packet/attachments.ts";
import GitState, { type GitStatusSnapshot } from "../schemes/git-state.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import type { PlurnkSchemeContext } from "../schemes/scheme-types.ts";
import type ExecutorRegistry from "../schemes/ExecutorRegistry.ts";
import type { EngineNotifications } from "../session/notifications.ts";
// Shared module imported by both Engine and the digest, so wire
// projection and digest projection are structurally one function — no
// drift between wire and digest possible.
import PacketWire from "../packet/packet-wire.ts";
import { RECEIPT_RESERVE, reserved, type ContextFit } from "../packet/ContextFit.ts";
import Results, { type SchemeResult } from "../sql/results.ts";
import Turn, { type InferenceEvidence, type TurnRow } from "../session/Turn.ts";
import type ClientInteractions from "../session/ClientInteractions.ts";
import GracefulGateSuspendError from "../session/GracefulGateSuspendError.ts";

// TurnRunner owns one inference cycle and any initialization turn
// that precedes provider admission; Engine retains the surrounding loop
// lifecycle and public facade.
import type NoticeChannel from "../packet/NoticeChannel.ts";
import type ProblemLog from "../packet/ProblemLog.ts";
import { type StrikeOutcome } from "./StrikeRail.ts";
import type PacketBuilder from "../packet/PacketBuilder.ts";
import { type ChatMessage, type WindowOverflow } from "../packet/PacketBuilder.ts";
import type Dispatcher from "./Dispatcher.ts";
import type { DispatchContext, DispatchResult } from "./Dispatcher.ts";
import SessionName from "../session/SessionName.ts";
import TurnOps from "../packet/TurnOps.ts";
import EmissionSplit, { DIRECTIVE } from "./EmissionSplit.ts";
import InitializationTurn from "./InitializationTurn.ts";
import ProviderRecovery from "./ProviderRecovery.ts";
import ProviderAttemptRunner, {
    LOOP_TIMEOUT_REASON,
    turnResult,
    type MaterializedModelRequest,
    type ProviderEmission,
} from "./ProviderAttemptRunner.ts";

export { LOOP_TIMEOUT_REASON };

export type EngineProblemKind = keyof typeof ENGINE_PROBLEMS;

const assertOpenPaths = (value: unknown, source: string): string[] => {
    if (!Array.isArray(value) || !value.every((path): path is string => typeof path === "string" && path.length > 0)) {
        throw new TypeError(`${source}: expected an array of non-empty strings`);
    }
    return value;
};

// Per-emission action ceiling — OFF by default. `-1` (or unset) = no cap:
// every generated op dispatches. Runaway degeneration is a sampler concern (repetition penalty),
// not grounds to drop already-generated work. A non-negative value is a ceiling that inner tiers
// may tighten (min wins), never widen ({§operator-config-workspace-settings}).
const parseMaxCommands = (raw: string | undefined): number => {
    if (raw === undefined || raw.length === 0) return Number.POSITIVE_INFINITY;
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 0) return Number.POSITIVE_INFINITY;
    return n;
};

// Provider contract owned by @plurnk/plurnk-providers; engine is the consumer.
import TurnMaterialization from "./TurnMaterialization.ts";
import BareBatchRunner from "./BareBatchRunner.ts";
import { TURN_STATUS_IMPLICIT_CONTINUE, outputAllowance, type ENGINE_PROBLEMS, type OutputCut } from "./turn-signals.ts";
import AdmittedTurnExecutor from "./AdmittedTurnExecutor.ts";

// {§tokenomics} — a request through the room: the wire the provider assessed, or the overflow
// that ends the loop.
type AdmittedRequest =
    | {
        readonly request: TurnRequest;
        readonly wire: MaterializedModelRequest;
        readonly capacity: ProviderRequestCapacity;
        readonly initialCandidateIndex: number;
        readonly initialFailure: boolean;
        readonly overflow: null;
    }
    | {
        readonly request: TurnRequest;
        readonly wire: null;
        readonly capacity: null;
        readonly initialCandidateIndex: 0;
        readonly initialFailure: false;
        readonly overflow: WindowOverflow;
    };

export type EngineTurnResult = {
    createdTurnIds: number[];
    turnId: number;
    status: number;
    outcomes: StrikeOutcome[];
    progressed: boolean;
    fingerprint: string;
    capacityHardStop: boolean;
    // {§engine-rails} — the recovery budget is spent: the loop parks instead of failing.
    providerParked: boolean;
    providerFailure?: SchemeResult;
    emptyTurn: boolean;
    // {§operation-results} — the allowance ended the turn's final emission; null when it did not.
    outputCut: OutputCut | null;
    emissionAttempts: number;
    emissionExhausted: boolean;
    rejectedModelEntryId?: number;
    capacityFailure?: SchemeResult;
    curationFailure?: SchemeResult;
    producer: "model";
    kind: "inference";
};

export type BareBatchResult = {
    readonly statement: BareStatement;
    readonly modelCallId: number | null;
    readonly result: DispatchResult;
};

export type BareExecution = {
    readonly provider: Provider;
    readonly loopSequence: number;
    readonly turnSequence: number;
    readonly signal: AbortSignal | undefined;
};

export type AdmittedTurnResult = {
    readonly status: number;
    readonly outcomes: StrikeOutcome[];
    readonly progressed: boolean;
    readonly fingerprint: string;
    readonly emptyTurn: boolean;
};

// {§tokenomics} — the window's one terminal: the packet exceeds the model's window.
const WINDOW_OVERFLOW_DETAIL = "Context window overflow: the packet exceeds the model's window.";

const windowOverflowFailure = (overflow: WindowOverflow): SchemeResult => Results.failure(
    "engine:context",
    "window-overflow",
    413,
    WINDOW_OVERFLOW_DETAIL,
    {},
    { tokens: overflow.tokens, budget: overflow.budget, wall: overflow.wall, excess: overflow.excess },
);

// {§tokenomics} — over budget emits one packet-scoped notice (`budget_exceeded`); the gauge is the one home for the numbers.
const OVER_BUDGET_DETAIL = "Context exceeds budget; new `read` and `find` bodies fail `413` until `log:///` items are retired or moved.";
const OVER_BUDGET_DIRECTIVE = 'mcp({ server: "plurnk", tool: "kill", aside: "...", arguments: { path: "log:///..." } })';
// {§operation-results} — said once, in the next packet, of a continuing turn that omitted `note` at or above PLURNK_SERVICE_NOTE_REASONING_TOKENS.
const CONTINUED_WITHOUT_NOTE = "No `note` taken on previous turn.";

const INVALID_EMISSION_RECOVERY_MESSAGE = "Response rejected before dispatch; no operations were performed.";

// {§operation-results} — THE single derivation of a ceiling cut: a
// `length` finish is the engine's own allowance ending the emission, and it
// outranks every other diagnosis (parser symptom, rails verdict) on every
// path. Null means the emission was not cut by the allowance.
const outputCut = ({ split, response }: ProviderEmission, provider: Provider): OutputCut | null =>
    split.callMetadata.finishReason !== "length"
        ? null
        : { grant: response.capacity.responseMax ?? provider.outputBudget };

type TurnDispatch = (context: DispatchContext) => Promise<DispatchResult>;
type WarmWorkspace = (
    context: PlurnkSchemeContext,
    invalidate?: boolean,
    materialize?: boolean,
) => Promise<void>;

// runTurn is six phases over four records. The turn container (phase 1) is what
// derivation (2) and the initialization turn read; the request (3) is what the
// provider attempt loop (4) sends and may rebuild, over its own bookkeeping; the
// emission (4) is what admission (5) and settlement (6) consume. Each record names
// exactly the locals that cross its phase boundary.

// runTurn's arguments with their defaults applied.
export type TurnArgs = {
    readonly provider: Provider;
    readonly fallbackProviders: readonly Provider[];
    readonly childProvider: Provider;
    readonly messages: ChatMessage[];
    readonly workspaceId: number;
    readonly sessionId: number;
    readonly loopId: number;
    readonly signal: AbortSignal | undefined;
    readonly onDispatch: ((logEntryId: number) => void) | undefined;
    readonly onSettled: ((logEntryId: number) => void | Promise<void>) | undefined;
    readonly maxTurns?: number;
    readonly turnNumber: number;
    readonly invalidEmissionRecoveryEntryId: number | null | undefined;
    readonly laneLease: InferenceLaneLease | undefined;
    readonly onLaneHandoff: ((handoff: InferenceLaneHandoff) => void) | undefined;
    readonly onLaneYield: (() => void) | undefined;
    readonly onLaneWait: ((state: InferenceLaneQueueState) => void) | undefined;
    readonly onLaneResumed: (() => void) | undefined;
};

// Phase 1 — the producer-neutral turn container: the turns opened for this cycle
// and the initialization plan the session's first turn executes. The model turn is
// opened here only when no initialization turn precedes it.
type TurnContainer = {
    readonly sessionName: string;
    readonly transientOpenLogEntryId: number | null;
    readonly loopSequence: number;
    readonly createdTurnIds: number[];
    readonly initializationTurn: TurnRow | null;
    readonly initializationStatements: Array<FindStatement | ReadStatement>;
    readonly modelTurn: TurnRow | null;
    readonly systemCtx: PlurnkSchemeContext;
};

// What packet assembly reads from the turn; the fit test rebuilds from the same facts ({§tokenomics}).
type PacketFacts = {
    readonly turnId: number;
    readonly seq: number;
    readonly gitStatus: GitStatusSnapshot | null;
    readonly notices: Notice[];
    readonly transientOpenLogEntryId: number | null;
};

// Phase 3 — the model request: the inference turn's identity, its action cursor and
// the packet, which admission rebuilds ({§tokenomics}) and the attempt loop re-attributes per call.
export type TurnRequest = PacketFacts & {
    // {§tokenomics} — the measure every row this turn lands is tested against.
    readonly fit: ContextFit;
    readonly createdTurnIds: number[];
    readonly sessionName: string;
    readonly loopSeq: number;
    readonly systemCtx: PlurnkSchemeContext;
    readonly maxLoopNoticeId: number;
    nextActionIndex: number;
    packet: RequestPacket;
};
export default class TurnRunner {
    readonly #db: Db;
    readonly #schemes: SchemeRegistry;
    readonly #mimetypes: Mimetypes;
    readonly #weighContent: (text: string) => number;
    readonly #notices: NoticeChannel;
    readonly #problems: ProblemLog;
    readonly #packets: PacketBuilder;
    readonly #dispatcher: Dispatcher;
    readonly #notify: EngineNotifications;
    readonly #executors: () => ExecutorRegistry | undefined;
    readonly #loopSignal: (loopId: number) => AbortSignal | undefined;
    readonly #interactions: ClientInteractions;
    readonly #warmWorkspace: WarmWorkspace;
    readonly #dispatch: TurnDispatch;
    readonly #loopGauge: (loopId: number) => Promise<ApplicationGauge>;
    readonly #materialization: TurnMaterialization;
    readonly #bareBatch: BareBatchRunner;
    readonly #admitted: AdmittedTurnExecutor;
    readonly #providerAttempts: ProviderAttemptRunner;

    constructor({
        db,
        schemes,
        mimetypes,
        weigh,
        notices,
        problems,
        packets,
        dispatcher,
        notify,
        executors,
        loopSignal,
        interactions,
        warmWorkspace,
        dispatch,
        resolveSessionProviderIdentity,
        resolveCallAttribution,
        loopGauge,
    }: {
        db: Db;
        schemes: SchemeRegistry;
        mimetypes: Mimetypes;
        weigh: (text: string) => number;
        notices: NoticeChannel;
        problems: ProblemLog;
        packets: PacketBuilder;
        dispatcher: Dispatcher;
        notify: EngineNotifications;
        executors: () => ExecutorRegistry | undefined;
        loopSignal: (loopId: number) => AbortSignal | undefined;
        interactions: ClientInteractions;
        warmWorkspace: WarmWorkspace;
        dispatch: TurnDispatch;
        resolveSessionProviderIdentity: (sessionId: number) => Promise<{ sessionId: string }>;
        resolveCallAttribution: (args: {
            readonly provider: Provider;
            readonly loopId: number;
            readonly turnId: number;
            readonly callKind: ProviderCallKind;
        }) => Promise<ProviderCallAttribution | undefined>;
        loopGauge: (loopId: number) => Promise<ApplicationGauge>;
    }) {
        this.#db = db;
        this.#schemes = schemes;
        this.#mimetypes = mimetypes;
        this.#weighContent = weigh;
        this.#notices = notices;
        this.#problems = problems;
        this.#packets = packets;
        this.#dispatcher = dispatcher;
        this.#notify = notify;
        this.#executors = executors;
        this.#loopSignal = loopSignal;
        this.#interactions = interactions;
        this.#warmWorkspace = warmWorkspace;
        this.#dispatch = dispatch;
        this.#loopGauge = loopGauge;
        this.#providerAttempts = new ProviderAttemptRunner({
            db: this.#db,
            schemes: this.#schemes,
            mimetypes: this.#mimetypes,
            notices: this.#notices,
            problems: this.#problems,
            packets: this.#packets,
            notify: this.#notify,
            executors: this.#executors,
            loopSignal: this.#loopSignal,
            resolveSessionProviderIdentity,
            resolveCallAttribution,
            recordInference: (inferenceArgs) => this.#recordInference(inferenceArgs),
        });
        this.#materialization = new TurnMaterialization({ db: this.#db, weighContent: this.#weighContent, mimetypes: this.#mimetypes });
        this.#bareBatch = new BareBatchRunner({
            db: this.#db,
            providerAttributions: (p, ctx) => this.#providerAttempts.providerAttributions(p, ctx),
            providerFailure: ProviderAttemptRunner.providerFailure,
            resolveCallAttribution,
        });
        this.#admitted = new AdmittedTurnExecutor({
            db: this.#db,
            schemes: this.#schemes,
            notices: this.#notices,
            problems: this.#problems,
            dispatcher: this.#dispatcher,
            bareBatch: this.#bareBatch,
            publishPassiveTurn: (passiveArgs) => this.publishPassiveTurn(passiveArgs),
            reconcileWorkspaceFiles: async (coords) => {
                const systemCtx = this.#schemeContext(coords, coords.turnId);
                const fsDivergences = await GitMembership.indexGitMembership(systemCtx);
                if (fsDivergences.length > 0) {
                    const gitStatus = await GitState.status(this.#db, coords.workspaceId, this.#loopSignal(coords.loopId));
                    await this.#materialization.logFsFictions(coords.workspaceId, fsDivergences, gitStatus);
                    await this.#warmWorkspace(systemCtx, true, false);
                }
            },
        });
    }

    async #recordInference(args: {
        workspaceId: number;
        sessionId: number;
        loopId: number;
        turnId: number;
        evidence: InferenceEvidence;
    }): Promise<void> {
        await Turn.recordInference(this.#db, args.turnId, args.evidence);
        if (this.#notify.loopPacketNotify === undefined) return;
        const packetCount = await this.#db.engine_loop_packet_count.get<{
            count: number; id: number; sequence: number;
        }>({ loop_id: args.loopId });
        if (packetCount === undefined) throw new Error(`loop ${args.loopId}: packet count row missing`);
        // {§tokenomics} The turn's inference is recorded: its packet and its call are the gauge now.
        const gauge = await this.#loopGauge(args.loopId);
        this.#notify.loopPacketNotify(args.workspaceId, {
            sessionId: args.sessionId,
            loopId: args.loopId,
            loopSeq: packetCount.sequence,
            packetCount: packetCount.count,
            gauge,
        });
    }

    // {§turn-record}: cancellation must be the cause, not merely concurrent.
    static #failureStatus(cause: unknown, signal: AbortSignal | undefined): 499 | 500 | 504 {
        if (signal?.aborted !== true) return 500;
        const seen = new Set<unknown>();
        let current = cause;
        while (!seen.has(current)) {
            if (current === signal.reason) return signal.reason === LOOP_TIMEOUT_REASON ? 504 : 499;
            if (!(current instanceof Error) || current instanceof AggregateError) break;
            seen.add(current);
            current = current.cause;
        }
        return 500;
    }

    // {§log-wire-format}: native parts come from the READ's immutable snapshot,
    // never from a source that may have changed since the observation.
    async #wireMessages(packet: RequestPacket, ctx: PlurnkSchemeContext, provider: Provider): Promise<MaterializedModelRequest> {
        const accepted = acceptedKinds(provider.inputModalities);
        const accepts = (kind: PacketAttachment["kind"]): boolean => accepted.includes(kind);
        const userCachePrefixes = PacketWire.userCachePrefixes(packet, accepts);
        if (accepted.length === 0 || !(packet.attachments ?? []).some((attachment) => accepts(attachment.kind))) {
            return {
                messages: PacketWire.packetToWireMessages(packet),
                nativeInputs: [],
                ...(userCachePrefixes === undefined ? {} : { userCachePrefixes }),
            };
        }
        const nativeInputs = new Set<string>();
        const messages = await PacketWire.wireMessages(packet, async (attachment) => {
            const bytes = await NativeContent.read(ctx.db, attachment.contentHash);
            nativeInputs.add(attachment.coordinate);
            return bytes;
        }, accepts);
        return {
            messages,
            nativeInputs: [...nativeInputs],
            ...(userCachePrefixes === undefined ? {} : { userCachePrefixes }),
        };
    }

    // One inference cycle: the six phases in order, over the records declared above.
    // A diversion (curation overflow, a provider failure, an exhausted emission)
    // completes the turn and returns; anything else that throws fails every turn
    // this cycle opened.
    async runTurn({
        provider, fallbackProviders = [], childProvider = provider, messages, workspaceId, sessionId, loopId, signal, onDispatch, onSettled,
        maxTurns, turnNumber = 1, invalidEmissionRecoveryEntryId, laneLease, onLaneHandoff, onLaneYield, onLaneWait, onLaneResumed,
    }: {
        provider: Provider;
        fallbackProviders?: readonly Provider[];
        childProvider?: Provider;
        messages: ChatMessage[];
        workspaceId: number; sessionId: number; loopId: number;
        signal?: AbortSignal;
        onDispatch?: (logEntryId: number) => void;
        onSettled?: (logEntryId: number) => void | Promise<void>;
        maxTurns?: number;
        // Model-attempt ordinal in the surrounding loop. Attempt 1 admits the
        // initial prompt only while its durable publication is still absent.
        turnNumber?: number;
        // An id identifies the rejected row informing this turn ({§engine-rails}
        // Contract Strikes: recovery is informed when the rail permits continuation).
        invalidEmissionRecoveryEntryId?: number | null;
        laneLease?: InferenceLaneLease;
        onLaneHandoff?: (handoff: InferenceLaneHandoff) => void;
        onLaneYield?: () => void;
        onLaneWait?: (state: InferenceLaneQueueState) => void;
        onLaneResumed?: () => void;
    }): Promise<EngineTurnResult> {
        const args: TurnArgs = {
            provider, fallbackProviders, childProvider, messages, workspaceId, sessionId, loopId, signal, onDispatch, onSettled,
            ...(maxTurns === undefined ? {} : { maxTurns }),
            turnNumber, invalidEmissionRecoveryEntryId, laneLease, onLaneHandoff, onLaneYield, onLaneWait, onLaneResumed,
        };
        const createdTurnIds: number[] = [];
        const turnSignal = this.#loopSignal(loopId) ?? signal;
        try {
            const suspendedTurn = await this.#db.turn_open_for_loop.get<{
                id: number;
                sequence: number;
                packet: string;
            }>({ loop_id: loopId });
            if (suspendedTurn !== undefined) {
                if (laneLease?.active) {
                    if (onLaneHandoff !== undefined) onLaneHandoff(laneLease.handoff());
                    else laneLease.release();
                }
                return await this.#resumeSuspendedTurn(args, suspendedTurn);
            }
            const container = await this.#openTurnContainer(args, createdTurnIds);
            const gitStatus = await this.#deriveWorkspace(args, container.systemCtx);
            if (container.initializationTurn !== null) {
                const { initializationTurn, loopSequence, sessionName, transientOpenLogEntryId } = container;
                await this.#db.engine_retire_aborted_initialization_entries.run({ session_id: sessionId });
                await InitializationTurn.run({
                    db: this.#db,
                    schemes: this.#schemes,
                    executors: this.#executors,
                    dispatcher: this.#dispatcher,
                    executeAdmittedTurn: this.executeAdmittedTurn.bind(this),
                    workspaceId,
                    sessionId,
                    loopId,
                    loopSequence,
                    sessionName,
                    initializationTurn,
                    initializationStatements: [],
                    fit: this.#fitFor(args, { turnId: initializationTurn.id, seq: initializationTurn.sequence, gitStatus, notices: [], transientOpenLogEntryId }),
                    signal: this.#loopSignal(loopId),
                    onDispatch,
                    onSettled,
                });
            }
            const composed = await this.#composeRequest(args, container, gitStatus);
            const admitted = await this.#admitPacket(args, composed);
            // {§tokenomics} — only the window ends a loop.
            if (admitted.overflow !== null) {
                if (laneLease?.active) laneLease.release();
                return await this.#failCuration(admitted.request, admitted.overflow);
            }
            const request = admitted.request;
            const finalTurnNotice = this.#packets.finalTurnNoticeFor(request.packet);
            if (finalTurnNotice !== null) {
                this.#notices.notify(args.workspaceId, args.sessionId, loopId, finalTurnNotice);
            }
            const attempts = await this.#providerAttempts.prepareProviderAttempts(
                args,
                request,
                admitted.wire,
                admitted.capacity,
                {
                    initialCandidateIndex: admitted.initialCandidateIndex,
                    initialFailure: admitted.initialFailure,
                    prepareCandidate: (candidate) =>
                        this.#prepareCandidate(args, request, candidate, this.#loopSignal(loopId) ?? signal),
                },
            );
            let emission: ProviderEmission;
            try {
                emission = await this.#providerAttempts.attemptProvider(args, request, attempts);
            } catch (error) {
                if (laneLease?.active) laneLease.release();
                return await this.#providerAttempts.settleProviderFailure(error, args, request, attempts);
            }
            await this.#acknowledgePacketNotices(loopId, request);
            if (!emission.split.emissionValid) {
                if (laneLease?.active) {
                    if (onLaneHandoff !== undefined) onLaneHandoff(laneLease.handoff());
                    else laneLease.release();
                }
                return await this.#rejectExhaustedEmission(args, request, emission);
            }
            emission = await this.#normalizeAdmittedEmission(args, emission);
            await this.#recordAdmittedEmission(args, request, emission);
            // {§provider-inference-admission}: release the active physical lane into inter-turn
            // handoff before executing admitted statements so BARE, proposals, client interactions,
            // and shell runs never deadlock or starve waiting sessions.
            if (laneLease?.active) {
                if (onLaneHandoff !== undefined) onLaneHandoff(laneLease.handoff());
                else laneLease.release();
            }
            return await this.#settleAdmittedTurn(args, request, emission);
        } catch (cause) {
            if (cause instanceof GracefulGateSuspendError) {
                throw cause;
            }
            const status = TurnRunner.#failureStatus(cause, turnSignal);
            const completionFailures: unknown[] = [];
            for (const createdTurnId of createdTurnIds) {
                try {
                    await Turn.failOpen(this.#db, createdTurnId, status);
                } catch (completionCause) {
                    completionFailures.push(completionCause);
                }
            }
            if (completionFailures.length > 0) {
                throw new AggregateError(
                    [cause, ...completionFailures],
                    "turn execution failed and its open turn containers could not all be completed",
                );
            }
            throw cause;
        } finally {
            await this.#notices.flush();
        }
    }

    // Phase 1 — the producer-neutral turn container. Every producer opens the same
    // durable turn and completes it only after its ordered operations settle; model
    // packets and provider metadata are optional inference evidence, not turn identity.
    async #openTurnContainer(args: TurnArgs, createdTurnIds: number[]): Promise<TurnContainer> {
        const { workspaceId, sessionId, loopId, invalidEmissionRecoveryEntryId } = args;
        const sessionName = await SessionName.forId(this.#db, sessionId);
        const transientOpenLogEntryId = typeof invalidEmissionRecoveryEntryId === "number"
            ? invalidEmissionRecoveryEntryId
            : null;
        const initialSequence = await this.#db.engine_next_turn_sequence.get<{ next: number }>({ loop_id: loopId });
        if (initialSequence === undefined) throw new Error("Engine.runTurn: next turn sequence is unavailable");
        // Turn-0 foists that belong to the Session (catalog preview, AGENTS) gate
        // on its first inference history, not on loop sequence: honest client or
        // runtime administrative turns may precede the first provider exchange.
        // Per-loop foists such as the initial message's publication
        // ({§message-arrival}) fire once per loop: the inbox row's publication state,
        // rather than the model-turn ordinal, prevents an overflow diversion from
        // replaying a message and its automatic path READs.
        const loopSequence = (await this.#db.engine_loop_sequence.get<{ sequence: number }>({ loop_id: loopId }))?.sequence ?? loopId;
        const priorInference = await this.#db.engine_session_has_inference_history.get<{ present: number }>({
            session_id: sessionId,
        });
        const sessionFirstInference = priorInference?.present === 0;
        // {§session-initialization-entry} — turn zero is an ordinary `_plurnk`
        // operation turn. Its model-facing zero is a phase label; durable turn
        // coordinates remain one-based.
        const initializationTurn = initialSequence.next === 1 && sessionFirstInference
            ? await Turn.open(this.#db, { loopId, producer: "_plurnk", kind: "initialization" })
            : null;
        if (initializationTurn !== null) createdTurnIds.push(initializationTurn.id);
        const modelTurn = initializationTurn === null
            ? await Turn.open(this.#db, { loopId, producer: "model", kind: "inference" })
            : null;
        if (modelTurn !== null) createdTurnIds.push(modelTurn.id);
        // {§env-delta} — creation atomically owns the ordinary session
        // baseline or fork snapshot. Packet assembly consumes, never invents,
        // that durable observation boundary.
        const ambientCursor = await this.#db.engine_initialize_ambient_cursor.get<{
            ambient_event_cursor: number | null;
        }>({ workspace_id: workspaceId, session_id: sessionId });
        if (ambientCursor?.ambient_event_cursor === null || ambientCursor === undefined) {
            throw new Error(`session ${sessionId} has no durable ambient observation boundary`);
        }
        const systemCtx = this.#schemeContext(args, initializationTurn?.id ?? modelTurn!.id);
        return {
            sessionName, transientOpenLogEntryId, loopSequence, createdTurnIds,
            initializationTurn, initializationStatements: [],
            modelTurn, systemCtx,
        };
    }

    // The `_plurnk` scheme context for one turn. Threaded per turn, never engine
    // state, so concurrent loops on different providers each read their own honest
    // tokenizer values.
    #schemeContext({ workspaceId, sessionId, loopId }: Pick<TurnArgs, "workspaceId" | "sessionId" | "loopId">, turnId: number): PlurnkSchemeContext {
        return {
            db: this.#db, workspaceId, sessionId, loopId, turnId,
            writer: "_plurnk",
            signal: this.#loopSignal(loopId),
            streamEventNotify: this.#notify.streamEventNotify,
            wakeSessionNotify: this.#notify.wakeSessionNotify,
            fileChangedNotify: this.#notify.fileChangedNotify,
            weigh: this.#weighContent,
            mimetypes: this.#mimetypes,
            defaultChannelFor: (s) => this.#schemes.defaultChannelFor(s, workspaceId),
            pushNotice: (notice) => this.#notices.push(workspaceId, sessionId, loopId, notice),
            requestInteraction: (request, signal = this.#loopSignal(loopId), entryId) => this.#interactions.request(
                request,
                { workspaceId, sessionId, loopId, turnId, ...(entryId === undefined ? {} : { entryId }) },
                signal,
            ),
        };
    }

    // Phase 2 — membership and derivation to completion, then the one git snapshot
    // every packet rebuild reads.
    async #deriveWorkspace({ workspaceId, loopId }: TurnArgs, systemCtx: PlurnkSchemeContext): Promise<GitStatusSnapshot | null> {
        // The persistent search-index pass (_search-index.maintain) attaches
        // every readable entry/log projection to complete graph/FTS derivations.
        // NOT an action: no log entry, no sequence slot,
        // not dispatched. There is no materialized manifest entry — the catalog
        // is served on demand by FIND: recursive when asked, shallow-mapped below.
        // SPEC {§membership} D4/D5 — git-ls-files workspace membership, resolved at
        // prompt-composition (EMI is eager + exhaustive — git is the only bound). When the
        // workspace's project_root is a git working tree, tracked files are
        // members without a client `add`; active members are materialized
        // (disk → body channel) so they appear in the catalog. No-ops
        // on headless / non-git workspaces. Runs BEFORE the derivation pump so
        // this turn's packet reflects them.
        // Joining here is the correctness boundary: passive workspace creation and
        // attachment spend nothing, while the model never runs against partial
        // graph/vector coverage.
        await this.#warmWorkspace(systemCtx, false);
        // The warm materialized membership before deriving. This second pass is the
        // ordinary cheap change detector and captures any drift that landed meanwhile.
        const fsDivergences = await GitMembership.indexGitMembership(systemCtx);
        // {§packet-inject} — one post-reconciliation snapshot supplies both
        // the compact packet summary and each causal file event's exact XY state.
        const gitStatus = await GitState.status(this.#db, workspaceId, this.#loopSignal(loopId));
        await this.#materialization.logFsFictions(workspaceId, fsDivergences, gitStatus);
        // The refresh above may have changed bodies (including model/client edits
        // since the startup warm). Re-derive to completion before packet/model
        // construction. Membership is already current, so this pass does not
        // consume the filesystem divergences a second time.
        await this.#warmWorkspace(systemCtx, true, false);
        return gitStatus;
    }

    // Phase 3 — the inference turn and its request: the prompts the model has not
    // seen, their open-path READs, the ambient and stream deltas, then the packet
    // ({§packet}).
    async #composeRequest(args: TurnArgs, container: TurnContainer, gitStatus: GitStatusSnapshot | null): Promise<TurnRequest> {
        const { workspaceId, sessionId, loopId } = args;
        // Initialization is a complete preceding turn, not a set of rows
        // interleaved with the model boundary. The engine may now acquire the
        // inference turn inside the same warmed workspace cycle.
        const modelTurn = container.modelTurn ?? await Turn.open(this.#db, { loopId, producer: "model", kind: "inference" });
        if (container.modelTurn === null) container.createdTurnIds.push(modelTurn.id);
        const { id: turnId, sequence: seq } = modelTurn;
        const systemCtx = this.#schemeContext(args, turnId);
        // {§tokenomics} — one measure for everything this turn lands: the budget less the packet as it
        // would render now. The drained notices join the same facts below.
        const facts: PacketFacts = { turnId, seq, gitStatus, notices: [], transientOpenLogEntryId: container.transientOpenLogEntryId };
        const fit = this.#fitFor(args, facts);
        const messages = await this.#publishMessages(args, turnId, fit);
        let nextActionIndex = await this.#readOpenPaths(args, turnId, messages.openPaths, messages.nextActionIndex, fit);
        // {§env-delta} — materialize ambient observations before packet
        // composition and reserve their action indices. {§exec-stream} owns the
        // distinct byte-cursor path for this session's streams.
        const ambientEntries = await this.#materialization.materializeEnvironmentDeltas({ workspaceId, sessionId, loopId, turnId, fromSequence: nextActionIndex, fit });
        nextActionIndex += ambientEntries.length;
        const streamEntries = await this.#materialization.materializeStreamDeltas({ workspaceId, sessionId, loopId, turnId, fromSequence: nextActionIndex, fit });
        nextActionIndex += streamEntries.length;
        await Turn.observeCompletions(this.#db, turnId);
        // {§notifications}: materialized observations are
        // ordinary committed log rows, not packet-only content.
        for (const id of [...ambientEntries, ...streamEntries]) {
            args.onDispatch?.(id);
            await args.onSettled?.(id);
        }
        // The post-reconciliation Git snapshot above is threaded into the packet
        // and every budget rebuild; overflow never shells again.
        // Peek durable loop notices non-destructively so every overflow rebuild sees the same set,
        // and acknowledge them only once a completed emission call returns ({§operation-results}).
        const { maxId: maxLoopNoticeId, notices: queuedNotices } = await this.#notices.peekDurable(loopId);
        facts.notices.push(...queuedNotices);
        // Build the model request packet ({§packet}). The log build
        // queries log_entries scoped to the session, including this turn's newly
        // published message arrivals.
        const packet = await this.#buildPacket(args, facts);
        return { ...facts, fit, createdTurnIds: container.createdTurnIds, sessionName: container.sessionName, loopSeq: container.loopSequence, systemCtx, maxLoopNoticeId, nextActionIndex, packet };
    }

    // Pre-model writes. Each message the model has not seen yet becomes an inbound `SEND`
    // row; model operations continue the same turn sequence after these rows. Returns the
    // next action index and the messages' open paths.
    async #publishMessageRows(
        { workspaceId, sessionId, loopId, onDispatch, onSettled }: Pick<TurnArgs, "workspaceId" | "sessionId" | "loopId"> & Partial<Pick<TurnArgs, "onDispatch" | "onSettled">>,
        turnId: number,
        unpublished: ReadonlyArray<{
            id: number;
            ordinal: number;
            source: string | null;
            body: string;
            open_paths: string;
            evidence: string;
            path: string;
            durable_path: string;
        }>,
        fit: ContextFit,
    ): Promise<{ nextActionIndex: number; openPaths: string[] }> {
        let nextActionIndex = 1;
        const openPaths: string[] = [];
        const selected = unpublished.map((message) => assertOpenPaths(JSON.parse(message.open_paths) as unknown, `Message ${message.id} open_paths`));
        const pendingPaths = selected.reduce((count, paths) => count + paths.length, 0);
        for (const [index, message] of unpublished.entries()) {
            openPaths.push(...selected[index]);
            const parsedEvidence: unknown = JSON.parse(message.evidence);
            const rawActor = isRecord(parsedEvidence) && isRecord(parsedEvidence.actor) ? parsedEvidence.actor : null;
            const outputSchema = isRecord(parsedEvidence) && isRecord(parsedEvidence.outputSchema) ? parsedEvidence.outputSchema : undefined;
            const deliveryKind: "message" | "event" | undefined =
                isRecord(parsedEvidence) && (parsedEvidence.kind === "message" || parsedEvidence.kind === "event")
                    ? parsedEvidence.kind
                    : undefined;
            const actor: ExteriorActorProfile | undefined =
                rawActor !== null && typeof rawActor.id === "string" && typeof rawActor.handle === "string"
                    ? {
                          id: rawActor.id,
                          handle: rawActor.handle,
                          ...(typeof rawActor.name === "string" && rawActor.name.length > 0 ? { name: rawActor.name } : {}),
                      }
                    : undefined;
            const logEntryId = await this.#materialization.writeArrivalLog({
                workspaceId, sessionId, loopId, turnId, sequence: nextActionIndex++, body: message.body, source: message.source, resource: message.path,
                ...(deliveryKind === undefined ? {} : { deliveryKind }),
                ...(actor === undefined ? {} : { actor }),
                ...(outputSchema === undefined ? {} : { outputSchema }),
                selfAddressed: message.source !== null && message.source === message.durable_path,
                fit: reserved(fit, unpublished.length - index - 1 + pendingPaths),
            });
            const published = await this.#db.drain_publish_message.get<{ id: number }>({ id: message.id, log_entry_id: logEntryId });
            if (published === undefined) throw new Error(`TurnRunner.#publishMessages: message ${message.id} was already published`);
            onDispatch?.(logEntryId);
            await onSettled?.(logEntryId);
        }
        return { nextActionIndex, openPaths };
    }

    // {§message-arrival}: the loop contains every message that arrived before this
    // boundary. Publish each unpublished inbox row oldest-first, exactly once, as an inbound
    // SEND row ({§message-arrival}); its selected paths ride along for the READs that follow.
    async #publishMessages(
        args: TurnArgs,
        turnId: number,
        fit: ContextFit,
    ): Promise<{ nextActionIndex: number; openPaths: string[] }> {
        const unpublished = await this.#db.drain_unpublished_messages_for_loop.all<{
            id: number; ordinal: number; source: string | null; body: string; open_paths: string; evidence: string; path: string; durable_path: string;
        }>({ loop_id: args.loopId });
        return this.#publishMessageRows(args, turnId, unpublished, fit);
    }

    // {§message-arrival} {§tokenomics}: publish non-waking (`wake: false`) arrivals in a `_plurnk`
    // maintenance turn without starting or extending model inference, applying arrival context-fit
    // whenever a model route is configured so oversized passive payloads land born-folded.
    async publishPassiveTurn(
        args: Pick<TurnArgs, "workspaceId" | "sessionId" | "loopId"> & Partial<Pick<TurnArgs, "onDispatch" | "onSettled">> & {
            readonly fit?: ContextFit;
            readonly provider?: Provider | null;
            readonly systemPrompt?: string;
        },
    ): Promise<{ turnSeq: number } | undefined> {
        const unpublished = await this.#db.drain_unpublished_passive_messages_for_loop.all<{
            id: number; ordinal: number; source: string | null; body: string; open_paths: string; evidence: string; path: string; durable_path: string;
        }>({ loop_id: args.loopId });
        if (unpublished.length === 0) return undefined;
        await this.#db.engine_initialize_ambient_cursor.get({
            workspace_id: args.workspaceId,
            session_id: args.sessionId,
        });
        const turn = await Turn.open(this.#db, {
            loopId: args.loopId,
            producer: "_plurnk",
            kind: "maintenance",
        });
        let turnOpen = true;
        const passiveProvider = args.provider ?? null;
        const effectiveFit: ContextFit = args.fit ?? (passiveProvider !== null
            ? {
                remaining: async () =>
                    this.#packets.curationRemainingFor(
                        await this.#packets.buildRequestPacket({
                            initialMessages:
                                typeof args.systemPrompt === "string" && args.systemPrompt.length > 0
                                    ? [{ role: "system", content: args.systemPrompt }]
                                    : [],
                            workspaceId: args.workspaceId,
                            sessionId: args.sessionId,
                            loopId: args.loopId,
                            currentTurnSeq: turn.sequence,
                            provider: passiveProvider,
                            gitStatus: null,
                            notices: [],
                            transientOpenLogEntryId: null,
                            turnId: turn.id,
                        }),
                        RECEIPT_RESERVE,
                    ),
            }
            : { remaining: async () => null });
        try {
            const { nextActionIndex, openPaths } = await this.#publishMessageRows(args, turn.id, unpublished, effectiveFit);
            if (openPaths.length > 0) {
                await this.#readOpenPaths(args, turn.id, openPaths, nextActionIndex, effectiveFit);
            }
            turnOpen = false;
            await Turn.complete(this.#db, turn.id, 200);
            return { turnSeq: turn.sequence };
        } catch (cause) {
            if (turnOpen) {
                await Turn.failOpen(this.#db, turn.id, 500).catch(() => {});
            }
            throw cause;
        }
    }

    // {§methods-workspace-create}: selected resources belong to the message.
    // Publish it, then dispatch ordinary core READs in that same turn;
    // missing/non-member paths retain their normal 4xx. Returns the next action index.
    async #readOpenPaths({ workspaceId, sessionId, loopId, onDispatch, onSettled }: Pick<TurnArgs, "workspaceId" | "sessionId" | "loopId"> & Partial<Pick<TurnArgs, "onDispatch" | "onSettled">>, turnId: number, openPaths: string[], fromSequence: number, fit: ContextFit): Promise<number> {
        let nextActionIndex = fromSequence;
        for (const [index, raw] of openPaths.entries()) {
            const resourceRead: ReadStatement = {
                op: "read", aside: null, lineMarker: null, matcher: null,
                target: parsePath(PathSyntax.escapeTarget(raw)),
                headers: null,
                body: null, position: UNKNOWN_POSITION,
            };
            await this.#dispatch({
                statement: resourceRead, workspaceId, sessionId, loopId, turnId,
                sequence: nextActionIndex, origin: "_plurnk", onDispatch, onSettled,
                fit: reserved(fit, openPaths.length - index - 1),
            });
            nextActionIndex++;
        }
        return nextActionIndex;
    }

    async #buildPacket(args: TurnArgs, facts: PacketFacts): Promise<RequestPacket> {
        const { messages, workspaceId, sessionId, loopId, provider, maxTurns } = args;
        return this.#packets.buildRequestPacket({
            initialMessages: messages,
            workspaceId,
            sessionId,
            loopId,
            currentTurnSeq: facts.seq,
            provider,
            gitStatus: facts.gitStatus,
            notices: facts.notices,
            transientOpenLogEntryId: facts.transientOpenLogEntryId,
            turnId: facts.turnId,
            ...(maxTurns === undefined ? {} : { maxTurns }),
        });
    }

    // {§tokenomics} — the curatable room left for one more row, measured by building the packet as it
    // would render now: every row landed so far, every KILL already honoured. Null without a budget.
    #fitFor(args: TurnArgs, facts: PacketFacts): ContextFit {
        return {
            remaining: async () => this.#packets.curationRemainingFor(await this.#buildPacket(args, facts), RECEIPT_RESERVE),
        };
    }

    async #acknowledgePacketNotices(loopId: number, request: TurnRequest): Promise<void> {
        await this.#packets.acknowledgeNotices(request.packet);
        await this.#notices.acknowledgeDurable(loopId, request.maxLoopNoticeId);
    }

    // {§tokenomics} — one packet-scoped `budget_exceeded` notice and live client event, then the
    // packet rebuilt with that notice so its own weight is counted against `inputWall`.
    async #noteOverBudget(args: TurnArgs, request: TurnRequest): Promise<TurnRequest> {
        const { workspaceId, sessionId, loopId } = args;
        const notice: Notice = {
            source: "engine:capacity",
            kind: "budget_exceeded",
            level: "warn",
            message: OVER_BUDGET_DETAIL,
            directive: OVER_BUDGET_DIRECTIVE,
        };
        this.#notices.notify(workspaceId, sessionId, loopId, notice);
        const notices = [...request.notices, notice];
        const packet = await this.#buildPacket(args, { ...request, notices });
        return { ...request, notices, packet };
    }

    async #prepareCandidate(
        args: TurnArgs,
        current: TurnRequest,
        candidate: Provider,
        signal: AbortSignal | undefined,
        options: { readonly requireAvailableModalities?: boolean } = {},
    ): Promise<{
        readonly wire: MaterializedModelRequest;
        readonly capacity: ProviderRequestCapacity;
        readonly packet?: RequestPacket;
        readonly overBudgetNotice?: Notice;
    } | null> {
        const accepted = new Set(acceptedKinds(candidate.inputModalities));
        const requiredKinds = options.requireAvailableModalities === true
            ? this.#packets.availableAttachmentKindsFor(current.packet)
            : new Set((current.packet.attachments ?? []).map((attachment) => attachment.kind));
        if ([...requiredKinds].some((kind) => !accepted.has(kind))) {
            return null;
        }
        const packetKinds = new Set((current.packet.attachments ?? []).map((attachment) => attachment.kind));
        const needsRebuild = options.requireAvailableModalities === true
            && (
                [...requiredKinds].some((kind) => !packetKinds.has(kind))
                || candidate.inputCapacity !== args.provider.inputCapacity
                || candidate.model !== args.provider.model
            );
        const candidateArgs = needsRebuild ? { ...args, provider: candidate } : args;
        let candidatePacket = needsRebuild
            ? await this.#buildPacket(candidateArgs, current)
            : current.packet;
        let overBudgetNotice: Notice | undefined;
        if (this.#packets.windowOverflow(candidatePacket, candidate) !== null) {
            return null;
        }
        if (needsRebuild && this.#packets.curationOverflow(candidatePacket) !== null) {
            overBudgetNotice = {
                source: "engine:capacity",
                kind: "budget_exceeded",
                level: "warn",
                message: OVER_BUDGET_DETAIL,
                directive: OVER_BUDGET_DIRECTIVE,
            };
            candidatePacket = await this.#buildPacket(candidateArgs, {
                ...current,
                notices: [...current.notices, overBudgetNotice],
            });
            if (this.#packets.windowOverflow(candidatePacket, candidate) !== null) {
                return null;
            }
        }
        const wire = await this.#wireMessages(candidatePacket, current.systemCtx, candidate);
        let capacity: ProviderRequestCapacity;
        try {
            capacity = await candidate.assessRequestCapacity(wire.messages, undefined, signal);
        } catch (error) {
            if (error instanceof ProviderError && ProviderRecovery.RECOVERABLE.has(error.kind)) {
                return null;
            }
            throw error;
        }
        if (this.#packets.exactOverflow(candidatePacket, capacity) !== null) {
            return null;
        }
        return {
            wire,
            capacity,
            ...(needsRebuild ? { packet: candidatePacket } : {}),
            ...(overBudgetNotice === undefined ? {} : { overBudgetNotice }),
        };
    }

    // {§tokenomics} — one request through the room: over the wall by the estimate, it ends the loop;
    // over budget, it carries one row whose own weight takes the same wall ({§tokenomics});
    // then the provider assesses the exact wire request, and an exact refusal ends the loop
    // ({§tokenomics}). The daemon never hides, folds, or strips stored rows.
    async #admitPacket(args: TurnArgs, request: TurnRequest): Promise<AdmittedRequest> {
        const { provider, fallbackProviders, workspaceId, sessionId, loopId, signal, laneLease } = args;
        const activeSignal = this.#loopSignal(loopId) ?? signal;
        let current = request;
        const availableKinds = this.#packets.availableAttachmentKindsFor(current.packet);
        const primaryAccepted = new Set(acceptedKinds(provider.inputModalities));
        if (
            fallbackProviders.length > 0
            && [...availableKinds].some((kind) => !primaryAccepted.has(kind))
            && activeSignal?.aborted !== true
        ) {
            for (const [idx, candidate] of fallbackProviders.entries()) {
                const prepared = await this.#prepareCandidate(args, current, candidate, activeSignal, {
                    requireAvailableModalities: true,
                });
                if (prepared !== null) {
                    if (laneLease?.active) laneLease.release();
                    if (prepared.overBudgetNotice !== undefined) {
                        this.#notices.notify(workspaceId, sessionId, loopId, prepared.overBudgetNotice);
                    }
                    const admittedRequest: TurnRequest = prepared.packet === undefined
                        ? request
                        : {
                            ...request,
                            ...(prepared.overBudgetNotice === undefined
                                ? {}
                                : { notices: [...request.notices, prepared.overBudgetNotice] }),
                            packet: prepared.packet,
                        };
                    return {
                        request: admittedRequest,
                        wire: prepared.wire,
                        capacity: prepared.capacity,
                        initialCandidateIndex: idx + 1,
                        initialFailure: false,
                        overflow: null,
                    };
                }
            }
        }
        const estimated = this.#packets.windowOverflow(current.packet, provider);
        if (estimated !== null) {
            return { request: current, wire: null, capacity: null, initialCandidateIndex: 0, initialFailure: false, overflow: estimated };
        }
        if (this.#packets.curationOverflow(current.packet) !== null) {
            current = await this.#noteOverBudget(args, current);
            const afterNote = this.#packets.windowOverflow(current.packet, provider);
            if (afterNote !== null) {
                return { request: current, wire: null, capacity: null, initialCandidateIndex: 0, initialFailure: false, overflow: afterNote };
            }
        }
        const wire = await this.#wireMessages(current.packet, current.systemCtx, provider);
        let capacity: ProviderRequestCapacity;
        try {
            capacity = await provider.assessRequestCapacity(wire.messages, undefined, activeSignal, laneLease);
        } catch (error) {
            if (
                error instanceof ProviderError
                && ProviderRecovery.RECOVERABLE.has(error.kind)
                && fallbackProviders.length > 0
                && activeSignal?.aborted !== true
            ) {
                for (const [idx, candidate] of fallbackProviders.entries()) {
                    const prepared = await this.#prepareCandidate(args, current, candidate, activeSignal);
                    if (prepared !== null) {
                        if (laneLease?.active) laneLease.release();
                        this.#notices.push(workspaceId, sessionId, loopId, {
                            source: "engine:provider",
                            kind: "provider_unavailable",
                            level: "warn",
                            message: `${error.problem.title}: provider unavailable; failing over to alternate model route.`,
                        });
                        return {
                            request: current,
                            wire: prepared.wire,
                            capacity: prepared.capacity,
                            initialCandidateIndex: idx + 1,
                            initialFailure: true,
                            overflow: null,
                        };
                    }
                }
            }
            throw error;
        }
        const refused = this.#packets.exactOverflow(current.packet, capacity);
        if (refused !== null) {
            return { request: current, wire: null, capacity: null, initialCandidateIndex: 0, initialFailure: false, overflow: refused };
        }
        return { request: current, wire, capacity, initialCandidateIndex: 0, initialFailure: false, overflow: null };
    }

    // {§tokenomics} — the packet exceeds the model's window: the turn completes on the
    // overflow and the loop rules the terminal; no provider I/O.
    async #failCuration(request: TurnRequest, overflow: WindowOverflow): Promise<EngineTurnResult> {
        const curationFailure = windowOverflowFailure(overflow);
        await Turn.complete(this.#db, request.turnId, curationFailure.status);
        return turnResult(request, curationFailure.status, { curationFailure });
    }

    // Phase 5, refused — {§emission-admission}: every exhaustion publishes the
    // raw final response and its recovery fact; {§engine-rails} Contract Strikes rule
    // how many consecutive frame-contract violations the loop survives.
    async #rejectExhaustedEmission({ workspaceId, sessionId, loopId }: TurnArgs, request: TurnRequest, emission: ProviderEmission): Promise<EngineTurnResult> {
        const { split, response, servedProvider } = emission;
        const { turnId } = request;
        const rejectedModelEntryId = await this.#dispatcher.writeEmissionAttempt({
            verbatim: split.packetAssistant.content,
            sessionId,
            loopId,
            turnId,
            sequence: request.nextActionIndex,
            modelCallId: emission.modelCallId,
        });
        // {§emission-admission} — the informed turn carries the parser's own
        // diagnostic and position: the model sees WHY, not only that it was refused.
        const diagnostic = split.parseErrors[0];
        const cut = outputCut(emission, servedProvider);
        if (cut !== null) {
            this.#notices.push(workspaceId, sessionId, loopId, {
                source: "engine:capacity",
                kind: "output_truncated",
                level: "error",
                directive: DIRECTIVE.output,
                message: `Emission truncated at ${outputAllowance(cut)}; no operations were performed.`,
            });
        } else {
            this.#notices.push(workspaceId, sessionId, loopId, {
                source: "engine:grammar",
                kind: "invalid_emission",
                level: "error",
                directive: diagnostic?.recovery ?? DIRECTIVE.emission,
                message: diagnostic === undefined
                    ? INVALID_EMISSION_RECOVERY_MESSAGE
                    : `${INVALID_EMISSION_RECOVERY_MESSAGE} Parser: ${diagnostic.message}`,
                ...(diagnostic !== undefined && diagnostic.line > 0
                    ? { position: { type: "content-offset", line: diagnostic.line, column: diagnostic.column } }
                    : {}),
            });
        }
        await this.#recordInference({ workspaceId, sessionId, loopId, turnId, evidence: this.#providerAttempts.requestEvidence(servedProvider, request.packet, split, response) });
        await Turn.complete(this.#db, turnId, TURN_STATUS_IMPLICIT_CONTINUE);
        return turnResult(request, TURN_STATUS_IMPLICIT_CONTINUE, {
            outcomes: [{ op: null, status: 500, problemType: "https://problems.plurnk.xyz/engine/invalid-emission-exhausted" }],
            fingerprint: `frame-contract-violation:${turnId}`,
            outputCut: cut,
            emissionAttempts: emission.emissionAttempts,
            emissionExhausted: true,
            rejectedModelEntryId,
        });
    }

    // Phase 5, admitted — the emission's notices, then {§packet}: admitted
    // emission data extends the packet while provider-call metadata remains on the
    // Turn row.
    async #normalizeAdmittedEmission(
        { workspaceId }: TurnArgs,
        emission: ProviderEmission,
    ): Promise<ProviderEmission> {
        const { split } = emission;
        const normalizedOps = await this.#dispatcher.normalizeAnchorPatterns(split.packetAssistant.ops, {
            workspaceId,
            origin: "model",
        });
        if (normalizedOps === split.packetAssistant.ops) return emission;
        const ops = [...normalizedOps];
        return {
            ...emission,
            split: {
                ...split,
                packetAssistant: {
                    ...split.packetAssistant,
                    ops,
                    ...(split.sourceBacked && ops.length > 0 ? { content: TurnOps.renderEmission(ops) } : {}),
                },
                emissionStatements: split.emissionStatements === null ? null : [...ops],
            },
        };
    }

    async #recordAdmittedEmission({ workspaceId, sessionId, loopId }: TurnArgs, request: TurnRequest, emission: ProviderEmission): Promise<void> {
        const { split, response, servedProvider } = emission;
        const { packetAssistant, callMetadata } = split; // raw assistant content is opaque — split, never interpreted — {§provider-surface}
        const cut = outputCut(emission, servedProvider);
        // {§outside-text} — a response cut at the output allowance with nothing admitted names the
        // cut, so the model reads the ceiling, never a parser symptom (#478).
        if (split.emptyTurn && cut !== null) {
            this.#notices.push(workspaceId, sessionId, loopId, {
                source: "engine:turn",
                kind: "output_truncated",
                level: "warn",
                directive: DIRECTIVE.output,
                message: `Emission truncated at ${outputAllowance(cut)}; no authored operations were performed.`,
            });
        }
        // Non-fatal provider transport notices on an accepted turn. Forward each
        // Notice with a content-offset `line:col`;
        // the model resolves it against its own emission — READ ops://<session>/<loop>/<turn> at the
        // cited lines ({§log-history-projection}) — not an embedded snippet that would duplicate the emission.
        for (const notice of response.notices ?? []) {
            const located = typeof notice.position === "number"
                ? EmissionSplit.offsetToLineColumn(packetAssistant.content, notice.position)
                : null;
            this.#notices.push(workspaceId, sessionId, loopId, {
                source: notice.source,
                kind: notice.kind,
                ...(notice.directive === undefined ? {} : { directive: notice.directive }),
                message: notice.message ?? "",
                level: notice.level,
                ...(located !== null
                    ? { position: { type: "content-offset", line: located.line, column: located.column } }
                    : {}),
            });
        }
        if (cut !== null && !split.emptyTurn) {
            this.#notices.push(workspaceId, sessionId, loopId, {
                source: "engine:capacity",
                kind: "output_truncated",
                directive: DIRECTIVE.output,
                message: `Emission truncated at ${outputAllowance(cut)}.`,
                level: "warn",
            });
        }
        // Attach the admitted inference evidence. `ModelCall.observeResponse` already persisted
        // `response.assistantRaw` in `model_call_responses`, so `turns.packet` stores `null` and
        // `turn_packets` / `engine_emission_history` coalesce it without duplicating payloads (#1695).
        const packet = StoredPacket.admit(request.packet, packetAssistant, null);
        await this.#recordInference({
            workspaceId, sessionId, loopId, turnId: request.turnId,
            evidence: {
                packet: StoredPacket.stringify(packet),
                sections: StoredPacket.sections(packet),
                usageCurationBudget: this.#packets.curationBudgetFor(request.packet), // {§tokenomics}
                finishReason: callMetadata.finishReason,
                model: callMetadata.model,
                // Opaque provider metadata. {§provider-surface}
                meta: JSON.stringify({ ...response.meta }),
            },
        });
    }

    // Phase 6 — the admitted program runs under the workspace's command ceiling and
    // the turn settles on the executor's verdict.
    async #settleAdmittedTurn(args: TurnArgs, request: TurnRequest, emission: ProviderEmission): Promise<EngineTurnResult> {
        const { provider, childProvider, workspaceId, sessionId, loopId, onDispatch, onSettled } = args;
        const { split, servedProvider } = emission;
        const coordinates = { sessionName: request.sessionName, loopSeq: request.loopSeq, turnSeq: request.seq };
        const turnFit = servedProvider === provider
            ? request.fit
            : this.#fitFor({ ...args, provider: servedProvider }, request);
        // {§operator-config-workspace-settings} — workspace PLURNK_SERVICE_MAX_COMMANDS
        // narrows the enclosing ceiling before the admitted program reaches the shared executor.
        const maxCommands = parseMaxCommands(
            await WorkspaceConfig.readEffectiveKey(this.#db, workspaceId, "PLURNK_SERVICE_MAX_COMMANDS"),
        );
        const executed = await this.executeAdmittedTurn({
            statements: split.packetAssistant.ops,
            source: split.sourceBacked ? split.packetAssistant.content : null,
            emission: split.emissionStatements === null ? null : {
                content: TurnOps.renderEmission(split.emissionStatements),
                statements: split.emissionStatements,
                ...coordinates,
            },
            sourceModelCallId: emission.modelCallId,
            origin: "model",
            workspaceId,
            sessionId,
            loopId,
            turnId: request.turnId,
            fromSequence: request.nextActionIndex,
            maxCommands,
            fit: turnFit,
            recoverableParseErrors: split.recoverableParseErrors,
            emptyTurn: split.emptyTurn,
            completionAllowed: split.completionAllowed,
            bare: {
                provider: childProvider,
                loopSequence: request.loopSeq,
                turnSequence: request.seq,
                signal: emission.signal,
            },
            onBeforeBare: args.onLaneYield,
            signal: emission.signal,
            onDispatch,
            onSettled,
        });
        // {§operation-results} — a continuing turn that executes work without a `note` while spending at least
        // PLURNK_SERVICE_NOTE_REASONING_TOKENS (> 0) of reasoning is told so in the next packet — skipped on
        // parked (`202`) or pure `wait`/`plurnk.question` suspension turns, resolved Open Messages, or when
        // another diagnostic/gate owns the turn.
        const ops = split.packetAssistant.ops;
        const cut = outputCut(emission, servedProvider);
        const hasNote = ops.some((statement) => "op" in statement && statement.op === "note");
        const isQuestionOrWait = (statement: PlurnkStatement): boolean =>
            ("op" in statement && statement.op === "wait")
            || (!("op" in statement && statement.op !== undefined) && statement.runtime === "plurnk" && statement.target?.raw === "question");
        const rawNoteReasoningThreshold = await WorkspaceConfig.readEffectiveKey(
            this.#db,
            workspaceId,
            "PLURNK_SERVICE_NOTE_REASONING_TOKENS",
        );
        const noteReasoningThreshold = Knob.integer("PLURNK_SERVICE_NOTE_REASONING_TOKENS", 0, {
            PLURNK_SERVICE_NOTE_REASONING_TOKENS: rawNoteReasoningThreshold,
        });
        const reportedReasoningTokens = aggregateProviderAccounting(emission.response.accounting)
            .knownUsage?.outputTokenDetails?.reasoningTokens;
        const turnReasoningTokens = reportedReasoningTokens !== undefined && reportedReasoningTokens > 0
            ? reportedReasoningTokens
            : emission.response.assistant.reasoning
                ? this.#weighContent(emission.response.assistant.reasoning)
                : 0;
        const unresolvedCount = ((await this.#db.message_unanswered_count.get<{ count: number }>({ loop_id: loopId }))?.count ?? 0);
        const onlyNotes = ops.length > 0 && ops.every((statement) => "op" in statement && statement.op === "note");
        if (executed.status === 102 && onlyNotes
            && cut === null
            && this.#packets.curationOverflow(request.packet) === null
            && split.recoverableParseErrors.length === 0
            && !executed.outcomes.some(({ status }) => status >= 400)
            && unresolvedCount > 0) {
            this.#notices.push(workspaceId, sessionId, loopId, {
                source: "engine:turn",
                kind: "open_messages_unresolved",
                level: "info",
                message: "Only `note` performed; Open Messages remain unresolved.",
                directive: 'mcp({ server: "plurnk", tool: "done", aside: "...", arguments: { text: "..." } })',
            });
        }
        if (executed.status === 102 && ops.length > 0
            && !hasNote
            && noteReasoningThreshold > 0
            && turnReasoningTokens >= noteReasoningThreshold
            && !ops.every(isQuestionOrWait)
            && cut === null
            && this.#packets.curationOverflow(request.packet) === null
            && split.recoverableParseErrors.length === 0
            && !executed.outcomes.some(({ status }) => status >= 400)
            && unresolvedCount > 0
            && (await request.fit.remaining()) !== 0) {
            this.#notices.push(workspaceId, sessionId, loopId, {
                source: "engine:turn", kind: "continued_without_note", level: "warn", directive: DIRECTIVE.note, message: CONTINUED_WITHOUT_NOTE,
            });
        }
        return turnResult(request, executed.status, {
            outcomes: executed.outcomes,
            progressed: executed.progressed,
            fingerprint: executed.fingerprint,
            emptyTurn: executed.emptyTurn,
            outputCut: cut,
            emissionAttempts: emission.emissionAttempts,
        });
    }

    // #note12 — extension reference docs are materialized beneath
    // plurnk:/// and mcp:/// by LoopDocs.

    async executeAdmittedTurn(...args: Parameters<AdmittedTurnExecutor["executeAdmittedTurn"]>): ReturnType<AdmittedTurnExecutor["executeAdmittedTurn"]> {
        return this.#admitted.executeAdmittedTurn(...args);
    }

    async #resumeSuspendedTurn(
        args: TurnArgs,
        suspended: { readonly id: number; readonly sequence: number; readonly packet: string },
    ): Promise<EngineTurnResult> {
        const { childProvider, workspaceId, sessionId, loopId, onDispatch, onSettled } = args;
        const turnId = suspended.id;
        const turnSignal = this.#loopSignal(loopId) ?? args.signal;
        const systemCtx = this.#schemeContext(args, turnId);
        await this.#warmWorkspace(systemCtx, false);
        const loopSeq = (await this.#db.engine_loop_sequence.get<{ sequence: number }>({ loop_id: loopId }))?.sequence ?? loopId;
        const parsedPacket = StoredPacket.assert(JSON.parse(suspended.packet), "stored packet", { sections: "absent" });
        const ops = StoredPacket.isAdmitted(parsedPacket)
            ? parsedPacket.assistant.ops
            : [];
        const maxCommands = parseMaxCommands(
            await WorkspaceConfig.readEffectiveKey(this.#db, workspaceId, "PLURNK_SERVICE_MAX_COMMANDS"),
        );
        const facts: PacketFacts = {
            turnId,
            seq: suspended.sequence,
            gitStatus: null,
            notices: [],
            transientOpenLogEntryId: null,
        };
        const fit = this.#fitFor(args, facts);
        const executed = await this.#admitted.resumeAdmittedTurn({
            statements: ops,
            workspaceId,
            sessionId,
            loopId,
            turnId,
            maxCommands,
            completionAllowed: true,
            bare: {
                provider: childProvider,
                loopSequence: loopSeq,
                turnSequence: suspended.sequence,
                signal: turnSignal,
            },
            onBeforeBare: args.onLaneYield,
            fit,
            signal: turnSignal,
            onDispatch,
            onSettled,
        });
        return {
            createdTurnIds: [],
            turnId,
            status: executed.status,
            outcomes: executed.outcomes,
            progressed: executed.progressed,
            fingerprint: executed.fingerprint,
            capacityHardStop: false,
            providerParked: false,
            emptyTurn: executed.emptyTurn,
            outputCut: null,
            emissionAttempts: 1,
            emissionExhausted: false,
            producer: "model",
            kind: "inference",
        };
    }
}
