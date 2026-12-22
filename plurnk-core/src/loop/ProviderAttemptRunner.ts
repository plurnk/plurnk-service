import { setTimeout as delay } from "node:timers/promises";
import {
    aggregateProviderAccounting, ProviderError,
    type Provider, type ProviderAttempt, type ProviderCallAttribution, type ProviderCallKind, type ProviderRequestAccounting, type ProviderRequestCapacity, type ProviderResponse, type UserCachePrefix,
} from "@plurnk/plurnk-providers";
import Meta, { Knob, type ExtensionAttributionContext } from "@plurnk/plurnk-meta";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import type { Db } from "../sql/Db.ts";
import type SchemeRegistry from "../schemes/SchemeRegistry.ts";
import type ExecutorRegistry from "../schemes/ExecutorRegistry.ts";
import type NoticeChannel from "../packet/NoticeChannel.ts";
import type ProblemLog from "../packet/ProblemLog.ts";
import type PacketBuilder from "../packet/PacketBuilder.ts";
import type { ChatMessage } from "../packet/PacketBuilder.ts";
import type { EngineNotifications } from "../session/notifications.ts";
import StoredPacket, { type RequestPacket } from "../packet/StoredPacket.ts";
import Turn, { type InferenceEvidence } from "../session/Turn.ts";
import ModelCall, { ModelCallPersistenceError, ProviderAccountingIntegrityError } from "./ModelCall.ts";
import ProviderRecovery from "./ProviderRecovery.ts";
import ProviderInstantiate from "./ProviderInstantiate.ts";
import EmissionSplit, { type SplitProviderResponse } from "./EmissionSplit.ts";
import SessionOwners from "../session/SessionOwners.ts";
import Results, { OperationFailureError, type SchemeResult } from "../sql/results.ts";
import { observed } from "../observe/spans.ts";
import { genAiRequestName, genAiRequestOptions, settleGenAiResponse } from "../observe/genai.ts";
import { PROVIDER_CALLS, recordCounter } from "../observe/metrics.ts";
import type { EngineTurnResult, TurnArgs, TurnRequest } from "./TurnRunner.ts";

// Every turn result carries the same shape; a diversion names only what differs.
export const turnResult = (
    { createdTurnIds, turnId }: Pick<TurnRequest, "createdTurnIds" | "turnId">,
    status: number,
    facts: Partial<EngineTurnResult> = {},
): EngineTurnResult => ({
    createdTurnIds,
    turnId,
    producer: "model",
    kind: "inference",
    status,
    outcomes: [],
    progressed: false,
    fingerprint: "",
    capacityHardStop: false,
    providerParked: false,
    emptyTurn: false,
    outputCut: null,
    emissionAttempts: 0,
    emissionExhausted: false,
    ...facts,
});

// The wall's abort reason — runLoop branches a mid-turn teardown to the 504 terminal on it.
export const LOOP_TIMEOUT_REASON = "loop_timeout";

export type MaterializedModelRequest = {
    readonly messages: ChatMessage[];
    readonly nativeInputs: readonly string[];
    readonly userCachePrefixes?: readonly (UserCachePrefix | undefined)[];
};

export type CandidatePreparation = (
    candidate: Provider,
) => Promise<{
    readonly wire: MaterializedModelRequest;
    readonly capacity: ProviderRequestCapacity;
    readonly packet?: RequestPacket;
} | null>;

// Phase 4 — the attempt loop's bookkeeping: every logical provider call's durable
// identities, the ordered route candidate chain, the recovery clock ({§engine-rails})
// and the wire spend, shared with the failure handler.
export type ProviderAttempts = {
    readonly candidates: readonly Provider[];
    readonly primaryWire: MaterializedModelRequest | null;
    readonly primaryCapacity: ProviderRequestCapacity | null;
    readonly prepareCandidate: CandidatePreparation | undefined;
    candidateIndex: number;
    activeProvider: Provider;
    wire: MaterializedModelRequest;
    capacity: ProviderRequestCapacity;
    response: ProviderAttempt | undefined;
    split: SplitProviderResponse | undefined;
    emissionAttempts: number;
    callInFlight: boolean;
    modelCallSequence: number;
    currentEmissionAttempt: number;
    attemptId: number | null;
    modelCall: ModelCall | null;
    recoveryStartedAt: number | null;
    recoveryFailures: number;
    parked: boolean;
    attributions: string[];
    readonly recoveryBudget: number;
    readonly recoveryBackoff: number;
    readonly signal: AbortSignal | undefined;
    readonly providerSessionId: string;
    // {§operation-results} (#465) — every physical exchange this turn pays
    // for, successes and failed calls alike, so the completion notice carries
    // the exact settled wire spend.
    readonly turnWireAccounting: ProviderRequestAccounting[];
};

// The completed exchange the attempt loop settled on, as admission and settlement read it.
export type ProviderEmission = {
    readonly servedProvider: Provider;
    readonly response: ProviderAttempt;
    readonly split: SplitProviderResponse;
    readonly modelCallId: number;
    readonly emissionAttempts: number;
    readonly signal: AbortSignal | undefined;
};

// {§notifications} — the per-call observer a provider streams reasoning through.
type ReasoningObserver = {
    readonly observeRequest: (...args: Parameters<ModelCall["observeRequest"]>) => ReturnType<ModelCall["observeRequest"]>;
    readonly observeReasoning: ((delta: string) => void) | undefined;
    readonly end: () => void;
};

const readEmissionAttempts = (): number => Knob.integer("PLURNK_SERVICE_EMISSION_ATTEMPTS", 1);

export default class ProviderAttemptRunner {
    readonly #db: Db;
    readonly #schemes: SchemeRegistry;
    readonly #mimetypes: Mimetypes;
    readonly #notices: NoticeChannel;
    readonly #problems: ProblemLog;
    readonly #packets: PacketBuilder;
    readonly #notify: EngineNotifications;
    readonly #executors: () => ExecutorRegistry | undefined;
    readonly #loopSignal: (loopId: number) => AbortSignal | undefined;
    readonly #resolveSessionProviderIdentity: (sessionId: number) => Promise<{ sessionId: string }>;
    readonly #resolveCallAttribution: (args: {
        readonly provider: Provider;
        readonly loopId: number;
        readonly turnId: number;
        readonly callKind: ProviderCallKind;
    }) => Promise<ProviderCallAttribution | undefined>;
    readonly #recordInference: (args: {
        workspaceId: number;
        sessionId: number;
        loopId: number;
        turnId: number;
        evidence: InferenceEvidence;
    }) => Promise<void>;

    constructor({
        db,
        schemes,
        mimetypes,
        notices,
        problems,
        packets,
        notify,
        executors,
        loopSignal,
        resolveSessionProviderIdentity,
        resolveCallAttribution,
        recordInference,
    }: {
        db: Db;
        schemes: SchemeRegistry;
        mimetypes: Mimetypes;
        notices: NoticeChannel;
        problems: ProblemLog;
        packets: PacketBuilder;
        notify: EngineNotifications;
        executors: () => ExecutorRegistry | undefined;
        loopSignal: (loopId: number) => AbortSignal | undefined;
        resolveSessionProviderIdentity: (sessionId: number) => Promise<{ sessionId: string }>;
        resolveCallAttribution: (args: {
            readonly provider: Provider;
            readonly loopId: number;
            readonly turnId: number;
            readonly callKind: ProviderCallKind;
        }) => Promise<ProviderCallAttribution | undefined>;
        recordInference: (args: {
            workspaceId: number;
            sessionId: number;
            loopId: number;
            turnId: number;
            evidence: InferenceEvidence;
        }) => Promise<void>;
    }) {
        this.#db = db;
        this.#schemes = schemes;
        this.#mimetypes = mimetypes;
        this.#notices = notices;
        this.#problems = problems;
        this.#packets = packets;
        this.#notify = notify;
        this.#executors = executors;
        this.#loopSignal = loopSignal;
        this.#resolveSessionProviderIdentity = resolveSessionProviderIdentity;
        this.#resolveCallAttribution = resolveCallAttribution;
        this.#recordInference = recordInference;
    }

    static providerFailure(error: unknown, signal: AbortSignal | undefined): SchemeResult {
        if (error instanceof ProviderError) {
            return { status: error.problem.status, problem: error.problem };
        }
        if (signal?.aborted === true) {
            const timedOut = signal.reason === LOOP_TIMEOUT_REASON;
            return Results.failure(
                "engine:provider",
                timedOut ? "provider-call-timeout" : "provider-call-cancelled",
                timedOut ? 504 : 499,
                timedOut
                    ? "The provider call was interrupted by the loop deadline."
                    : "The provider call was interrupted by loop cancellation.",
                {},
                { stage: "provider-request", retryable: false },
            );
        }
        console.error("Provider failed outside its Problem Details contract:", error);
        return Results.failure(
            "engine:provider",
            "provider-contract-violation",
            502,
            "The provider failed without returning its required Problem Details.",
            {},
            { stage: "provider-request", retryable: false },
        );
    }

    providerAttributions(
        provider: Provider,
        context: ExtensionAttributionContext,
    ): string[] {
        return [...Meta.composeAttributions(provider.attributions?.(context) ?? [])];
    }

    async #attemptAttributions(
        provider: Provider,
        context: ExtensionAttributionContext,
    ): Promise<string[]> {
        const tags = Meta.composeAttributions(
            this.#schemes.attributions(context),
            this.#executors()?.attributions(context) ?? [],
            await this.#mimetypes.attributions(context),
            provider.attributions?.(context) ?? [],
        );
        return [...tags];
    }

    // Phase 4's bookkeeping: the wire request, the recovery knobs, the signal the
    // provider sees, the client id and the session's provider identity.
    async prepareProviderAttempts(
        { provider, fallbackProviders, sessionId, loopId, signal }: TurnArgs,
        _request: TurnRequest,
        wire: MaterializedModelRequest,
        capacity: ProviderRequestCapacity,
        options: {
            readonly initialCandidateIndex?: number;
            readonly initialFailure?: boolean;
            readonly prepareCandidate?: CandidatePreparation;
        } = {},
    ): Promise<ProviderAttempts> {
        // {§engine-rails} — this turn's recovery clock: the first recoverable provider
        // failure starts it; the budget and backoff are the operator's.
        const recoveryBudget = ProviderRecovery.budget();
        const recoveryBackoff = ProviderRecovery.backoff();
        const providerSignal = this.#loopSignal(loopId) ?? signal;
        const { sessionId: providerSessionId } = await this.#resolveSessionProviderIdentity(sessionId);
        const candidates: readonly Provider[] = [provider, ...fallbackProviders];
        const initialIndex = options.initialCandidateIndex ?? 0;
        const initialFailure = options.initialFailure ?? initialIndex > 0;
        const activeProvider = candidates[initialIndex] ?? provider;
        return {
            candidates,
            primaryWire: initialIndex === 0 ? wire : null,
            primaryCapacity: initialIndex === 0 ? capacity : null,
            prepareCandidate: options.prepareCandidate,
            candidateIndex: initialIndex,
            activeProvider,
            wire,
            capacity,
            response: undefined,
            split: undefined,
            emissionAttempts: 0,
            callInFlight: false,
            modelCallSequence: 0,
            currentEmissionAttempt: 0,
            attemptId: null,
            modelCall: null,
            recoveryStartedAt: initialFailure ? Date.now() : null,
            recoveryFailures: initialFailure ? 1 : 0,
            parked: false,
            attributions: [],
            recoveryBudget,
            recoveryBackoff,
            signal: providerSignal,
            providerSessionId,
            turnWireAccounting: [],
        };
    }

    // Phase 4 — the provider attempt loop. Each iteration is one logical call: a
    // recoverable failure re-issues the same emission attempt, an invalid emission
    // spends one, and a valid emission ends the loop ({§emission-admission}).
    async attemptProvider(args: TurnArgs, request: TurnRequest, attempts: ProviderAttempts): Promise<ProviderEmission> {
        const { workspaceId, sessionId, loopId, signal } = args;
        // {§operation-results}: bracket the complete provider-attempt window with liveness notices.
        if (!signal?.aborted) this.#notices.push(workspaceId, sessionId, loopId, { source: "engine:turn", kind: "turn_awaiting_model", level: "info", message: "awaiting model response" });
        const attemptLimit = readEmissionAttempts();
        for (let attempt = 1; attempt <= attemptLimit;) {
            const verdict = await this.#issueProviderCall(args, request, attempts, attempt);
            if (verdict === "admitted") break;
            if (verdict === "rejected") {
                // {§emission-admission} — output-ceiling cuts (`finishReason === "length"`),
                // deterministic sampling (`temperature === 0` or fixed `seed`), and visitor
                // argument refusals on valid `mcp` frames cannot improve on an identical wire
                // packet: surface the truncation or parser recovery diagnostic immediately.
                const deterministic = attempts.activeProvider.temperature === 0 || attempts.activeProvider.seed !== undefined;
                const visitorRefusal = attempts.split !== undefined
                    && attempts.split.parseErrors.length > 0
                    && attempts.split.parseErrors.every((error) => error.source === "visitor");
                if (deterministic || attempts.split?.callMetadata.finishReason === "length" || visitorRefusal) break;
                attempt++;
            }
        }
        if (!signal?.aborted) {
            const wire = aggregateProviderAccounting(attempts.turnWireAccounting);
            this.#notices.push(workspaceId, sessionId, loopId, {
                source: "engine:turn",
                kind: "turn_generated",
                level: "info",
                message: "parsing model response",
                // {§operation-results} (#465) — the exact settled derivation,
                // never a second stored fact: a live watcher accrues loop cost per turn.
                accounting: {
                    requests: attempts.turnWireAccounting.length,
                    model: attempts.activeProvider.model,
                    costUsd: wire.costUsd,
                    knownCostUsd: wire.knownCostUsd,
                    inputTokens: wire.usage?.inputTokens ?? null,
                    knownInputTokens: wire.knownUsage?.inputTokens ?? null,
                    outputTokens: wire.usage?.outputTokens ?? null,
                    knownOutputTokens: wire.knownUsage?.outputTokens ?? null,
                    reasoningTokens: wire.usage?.outputTokenDetails?.reasoningTokens ?? null,
                    knownReasoningTokens: wire.knownUsage?.outputTokenDetails?.reasoningTokens ?? null,
                    cacheReadTokens: wire.usage?.inputTokenDetails?.cacheReadTokens ?? null,
                    knownCacheReadTokens: wire.knownUsage?.inputTokenDetails?.cacheReadTokens ?? null,
                    cacheWriteTokens: wire.usage?.inputTokenDetails?.cacheWriteTokens ?? null,
                    knownCacheWriteTokens: wire.knownUsage?.inputTokenDetails?.cacheWriteTokens ?? null,
                    calls: attempts.turnWireAccounting.flatMap((r) =>
                        r.usage !== undefined ? [{ model: r.model, usage: r.usage }] : [],
                    ),
                },
            });
        }
        if (attempts.response === undefined || attempts.split === undefined || attempts.modelCall === null) {
            throw new Error("provider attempt loop completed without a response");
        }
        const emission: ProviderEmission = {
            servedProvider: attempts.activeProvider,
            response: attempts.response,
            split: attempts.split,
            modelCallId: attempts.modelCall.id,
            emissionAttempts: attempts.emissionAttempts,
            signal: attempts.signal,
        };
        if (emission.split.packetAssistant.reasoning?.length) {
            await Turn.recordSource(this.#db, request.turnId, "reasoning", emission.split.packetAssistant.reasoning, { modelCallId: emission.modelCallId });
        }
        return emission;
    }

    // One logical provider call: its durable model call and attempt row, the exchange
    // under the reasoning observer, and its classification. {§engine-rails}
    // re-issues the same emission attempt; the parser's admission is the one verdict
    // on a completed exchange.
    async #issueProviderCall(
        args: TurnArgs, request: TurnRequest, attempts: ProviderAttempts, attempt: number,
    ): Promise<"admitted" | "rejected" | "reissued"> {
        const { workspaceId, sessionId, loopId } = args;
        const provider = attempts.activeProvider;
        // A recovery re-issue does not consume a grammar-emission attempt. Every
        // logical provider call still receives its own durable sequence and accounting.
        attempts.currentEmissionAttempt = attempt;
        attempts.modelCallSequence++;
        const attributionContext: ExtensionAttributionContext = Object.freeze({
            workspaceId: String(workspaceId),
            sessionId: attempts.providerSessionId,
            loop: request.loopSeq,
            turn: request.seq,
            attempt: attempts.modelCallSequence,
        });
        attempts.attributions = await this.#attemptAttributions(provider, attributionContext);
        request.packet = { ...request.packet, attributions: attempts.attributions };
        const callAttribution = await this.#resolveCallAttribution({
            provider,
            loopId,
            turnId: request.turnId,
            callKind: "emission",
        });
        const modelCall = await ModelCall.open(this.#db, {
            turnId: request.turnId,
            kind: "emission",
            attributions: attempts.attributions,
            model: provider.model,
        });
        attempts.modelCall = modelCall;
        const attemptRow = await this.#db.engine_open_turn_attempt.get<{ id: number }>({
            model_call_id: modelCall.id,
        });
        if (attemptRow === undefined) {
            throw new Error(`Engine.runTurn: provider call ${attempts.modelCallSequence} did not open`);
        }
        attempts.attemptId = attemptRow.id;
        attempts.callInFlight = true;
        const reasoning = this.#reasoningObserver(args, request, modelCall);
        let completedResponse: ProviderResponse;
        try {
            completedResponse = await this.#generate(args, request, attempts, modelCall, reasoning, callAttribution);
        } catch (error) {
            if (error instanceof ProviderError
                && ProviderRecovery.RECOVERABLE.has(error.kind)
                && attempts.signal?.aborted !== true) {
                await this.#recoverProviderFailure(args, request, attempts, modelCall, attemptRow.id, error);
                return "reissued";
            }
            // {§tokenomics} — admission already shed for an exact refusal of this wire request;
            // an upstream refusal is the provider's own 413.
            throw error;
        } finally {
            reasoning.end();
        }
        if (attempts.recoveryFailures > 0) {
            this.#notices.push(workspaceId, sessionId, loopId, {
                source: "engine:provider",
                kind: "provider_recovered",
                level: "info",
                message: "Provider recovered.",
            });
            attempts.recoveryFailures = 0;
            attempts.recoveryStartedAt = null;
        }
        attempts.response = completedResponse;
        attempts.turnWireAccounting.push(...completedResponse.accounting);
        await modelCall.observeResponse(completedResponse, null, attempts.wire.nativeInputs);
        const execRegistry = this.#executors();
        const split = EmissionSplit.splitResponse(
            completedResponse,
            execRegistry?.availableRuntimes(workspaceId) ?? [],
            execRegistry?.availableRuntimeTargets(workspaceId),
        );
        attempts.split = split;
        await this.#classifyProviderAttempt(attempts, attemptRow.id, split, attempt, split.emissionValid);
        return split.emissionValid ? "admitted" : "rejected";
    }

    // {§notifications} — only the parent emission is observed;
    // BARE has no observer on its isolated calls. Reasoning deltas cite the physical
    // request they stream in; a new request or the call's end closes the open span.
    #reasoningObserver({ workspaceId, sessionId, loopId }: TurnArgs, { turnId, loopSeq, seq: turnSeq }: TurnRequest, modelCall: ModelCall): ReasoningObserver {
        let reasoningStarted = false;
        let reasoningRequestSequence = 0;
        const end = (): void => {
            if (!reasoningStarted) return;
            this.#notify.reasoningEventNotify!(workspaceId, {
                sessionId,
                loopId,
                turnId,
                loopSeq,
                turnSeq,
                modelCallId: modelCall.id,
                requestSequence: reasoningRequestSequence,
                phase: "end",
            });
            reasoningStarted = false;
        };
        const observeRequest = async (...args: Parameters<ModelCall["observeRequest"]>) => {
            end();
            const settle = await modelCall.observeRequest(...args);
            reasoningRequestSequence = modelCall.requestSequence;
            return settle;
        };
        const observeReasoning = this.#notify.reasoningEventNotify === undefined
            ? undefined
            : (delta: string): void => {
                if (reasoningRequestSequence === 0) {
                    throw new Error("provider emitted reasoning before opening its physical request");
                }
                if (!reasoningStarted) {
                    reasoningStarted = true;
                    this.#notify.reasoningEventNotify!(workspaceId, {
                        sessionId,
                        loopId,
                        turnId,
                        loopSeq,
                        turnSeq,
                        modelCallId: modelCall.id,
                        requestSequence: reasoningRequestSequence,
                        phase: "start",
                    });
                }
                this.#notify.reasoningEventNotify!(workspaceId, {
                    sessionId,
                    loopId,
                    turnId,
                    loopSeq,
                    turnSeq,
                    modelCallId: modelCall.id,
                    requestSequence: reasoningRequestSequence,
                    phase: "content",
                    delta,
                });
            };
        return { observeRequest, observeReasoning, end };
    }

    // The exchange under its GenAI span: the packet's observations are recorded, the
    // provider generates against the wire request, and the call's accounting is
    // asserted whether it resolved or failed.
    async #generate(
        { provider: primaryProvider, workspaceId, laneLease }: TurnArgs, request: TurnRequest, attempts: ProviderAttempts,
        modelCall: ModelCall, reasoning: ReasoningObserver, callAttribution: ProviderCallAttribution | undefined,
    ): Promise<ProviderResponse> {
        const provider = attempts.activeProvider;
        const effectiveLease = provider === primaryProvider ? laneLease : undefined;
        return await observed( // {§observability-boundary}
            genAiRequestName(provider.model),
            { model: provider.model, attempt: attempts.modelCallSequence },
            async (span) => {
                try {
                    await this.#packets.recordObservations(request.packet);
                    const generated = await provider.generate({
                        messages: attempts.wire.messages,
                        ...(attempts.wire.userCachePrefixes === undefined
                            ? {}
                            : { userCachePrefixes: attempts.wire.userCachePrefixes }),
                        sessionId: attempts.providerSessionId,
                        workspaceId: String(workspaceId),
                        signal: attempts.signal,
                        observeRequest: reasoning.observeRequest,
                        observeReasoning: reasoning.observeReasoning,
                        callKind: "emission",
                        ...(callAttribution === undefined ? {} : { attribution: callAttribution }),
                        ...(effectiveLease === undefined ? {} : { laneLease: effectiveLease }),
                        capacity: attempts.capacity,
                    }); // {§provider-surface} {§provider-surface} {§provider-surface} {§emission-admission}
                    modelCall.assertAccounting(generated.accounting);
                    attempts.callInFlight = false;
                    recordCounter(PROVIDER_CALLS, {
                        model: provider.model,
                        attempt: attempts.modelCallSequence,
                        status: "resolved",
                    });
                    span.setAttribute("status", "resolved");
                    settleGenAiResponse(span, generated);
                    return generated;
                } catch (error) {
                    if (error instanceof ProviderError) {
                        modelCall.assertAccounting(error.accounting);
                        attempts.turnWireAccounting.push(...error.accounting);
                    }
                    throw error;
                }
            },
            genAiRequestOptions(
                ProviderInstantiate.providerIdOf(provider) ?? "other",
                provider.model,
            ),
        );
    }

    async #selectNextFallback(
        attempts: ProviderAttempts,
        fromIndex: number,
    ): Promise<{
        readonly index: number;
        readonly provider: Provider;
        readonly wire: MaterializedModelRequest;
        readonly capacity: ProviderRequestCapacity;
        readonly packet?: RequestPacket;
    } | null> {
        if (attempts.prepareCandidate === undefined) return null;
        for (let idx = fromIndex; idx < attempts.candidates.length; idx += 1) {
            const candidate = attempts.candidates[idx];
            if (idx === 0 && attempts.primaryWire !== null && attempts.primaryCapacity !== null) {
                return { index: 0, provider: candidate, wire: attempts.primaryWire, capacity: attempts.primaryCapacity };
            }
            const prepared = await attempts.prepareCandidate(candidate);
            if (prepared !== null) {
                return {
                    index: idx,
                    provider: candidate,
                    wire: prepared.wire,
                    capacity: prepared.capacity,
                    ...(prepared.packet === undefined ? {} : { packet: prepared.packet }),
                };
            }
        }
        return null;
    }

    // {§engine-rails} — a transient provider failure advances immediately to the next
    // compatible candidate in a heterogeneous route chain before entering backoff;
    // once all candidates in the pass fail availability, it waits and re-issues up to
    // the recovery budget, parking the loop instead of failing once the budget is spent.
    async #recoverProviderFailure(
        { workspaceId, sessionId, loopId, laneLease, onLaneWait, onLaneResumed }: TurnArgs, request: TurnRequest, attempts: ProviderAttempts,
        modelCall: ModelCall, attemptId: number, error: ProviderError,
    ): Promise<void> {
        const nextFallback = await this.#selectNextFallback(attempts, attempts.candidateIndex + 1);
        attempts.recoveryStartedAt ??= Date.now();
        const elapsed = Date.now() - attempts.recoveryStartedAt;
        if (nextFallback === null && elapsed >= attempts.recoveryBudget) {
            attempts.parked = true;
            throw error;
        }
        attempts.recoveryFailures += 1;
        const failure = ProviderAttemptRunner.providerFailure(error, attempts.signal);
        if (error.attempt !== undefined) {
            // {§provider-failure-normalization} — the interrupted response stays durable
            // as an unaccepted attempt; it is never admitted or replayed.
            await modelCall.observeResponse(error.attempt, failure, attempts.wire.nativeInputs);
            const execRegistry = this.#executors();
            await this.#classifyProviderAttempt(
                attempts,
                attemptId,
                EmissionSplit.splitResponse(
                    error.attempt,
                    execRegistry?.availableRuntimes(workspaceId) ?? [],
                    execRegistry?.availableRuntimeTargets(workspaceId),
                ),
                attempts.currentEmissionAttempt,
                false,
            );
        } else {
            await modelCall.fail(failure, error.capacity ?? null);
        }
        attempts.callInFlight = false;
        await this.#problems.record({
            sessionId,
            loopId,
            turnId: request.turnId,
            sequence: request.nextActionIndex++,
            origin: "_plurnk",
            source: "provider",
            result: failure,
            attrs: { retry: true },
        });
        if (nextFallback !== null) {
            if (laneLease?.active) laneLease.release();
            if (nextFallback.packet !== undefined) request.packet = nextFallback.packet;
            attempts.candidateIndex = nextFallback.index;
            attempts.activeProvider = nextFallback.provider;
            attempts.wire = nextFallback.wire;
            attempts.capacity = nextFallback.capacity;
            this.#notices.push(workspaceId, sessionId, loopId, {
                source: "engine:provider",
                kind: "provider_unavailable",
                level: "warn",
                message: `${failure.problem?.title ?? "Provider failure"}: provider unavailable; failing over to alternate model route.`,
            });
            return;
        }
        const wait = ProviderRecovery.wait(attempts.recoveryBackoff, attempts.recoveryFailures);
        this.#notices.push(workspaceId, sessionId, loopId, {
            source: "engine:provider",
            kind: "provider_unavailable",
            level: "warn",
            message: `${failure.problem?.title ?? "Provider failure"}: provider unavailable; retrying.`,
        });
        // An abort during the wait re-enters generate, which refuses on the aborted signal.
        // Release the inference lane during recovery backoff so peer sessions can use the GPU.
        if (laneLease?.active) {
            await laneLease.suspend(
                async () => {
                    await delay(wait, undefined, { signal: attempts.signal }).catch(() => undefined);
                },
                attempts.signal,
                onLaneWait,
            ).catch(() => undefined);
            onLaneResumed?.();
        } else {
            await delay(wait, undefined, { signal: attempts.signal }).catch(() => undefined);
        }
        if (attempts.candidates.length > 1) {
            const restarted = await this.#selectNextFallback(attempts, 0);
            if (restarted !== null) {
                if (restarted.packet !== undefined) request.packet = restarted.packet;
                attempts.candidateIndex = restarted.index;
                attempts.activeProvider = restarted.provider;
                attempts.wire = restarted.wire;
                attempts.capacity = restarted.capacity;
            }
        }
        // The response is still owed for this exact input. Failure rows remain
        // durable, but recursively materializing them would mutate and cache-bust
        // the request being recovered. {§engine-rails}
    }

    // The attempt row's verdict: accepted, or rejected with the parser's errors. The
    // classified emission attempt is the turn's spent count.
    async #classifyProviderAttempt(attempts: ProviderAttempts, id: number, split: SplitProviderResponse, emissionAttempt: number, accepted: boolean): Promise<void> {
        const result = await this.#db.engine_classify_turn_attempt_response.run({
            id,
            accepted: accepted ? 1 : 0,
            parse_errors: JSON.stringify(split.parseErrors),
        });
        if (result.changes !== 1) {
            throw new Error(`emission attempt ${id} was not awaiting classification`);
        }
        attempts.emissionAttempts = emissionAttempt;
    }

    // The provider-call failure handler. It owns only failures raised while a call
    // was in flight; parser, cost, SQL, and engine-contract failures retain their
    // original source.
    async settleProviderFailure(err: unknown, args: TurnArgs, request: TurnRequest, attempts: ProviderAttempts): Promise<EngineTurnResult> {
        if (err instanceof ModelCallPersistenceError || err instanceof ProviderAccountingIntegrityError) throw err;
        if (!attempts.callInFlight) throw err;
        attempts.callInFlight = false;
        if (attempts.attemptId === null || attempts.modelCall === null) {
            throw new Error("provider call failed without durable model-call and attempt identities", { cause: err });
        }
        const { workspaceId, sessionId, loopId } = args;
        const provider = attempts.activeProvider;
        const { turnId } = request;
        const failure = ProviderAttemptRunner.providerFailure(err, attempts.signal);
        const capacityFailure = err instanceof ProviderError && err.kind === "capacity_exceeded";
        // {§provider-failure-normalization} — a provider-declared interruption
        // carries response evidence without becoming a completed exchange.
        // Persist it as an unaccepted attempt before settling the failure.
        if (err instanceof ProviderError && err.attempt !== undefined) {
            attempts.response = err.attempt;
            await attempts.modelCall.observeResponse(err.attempt, failure, attempts.wire.nativeInputs);
            const execRegistry = this.#executors();
            attempts.split = EmissionSplit.splitResponse(
                err.attempt,
                execRegistry?.availableRuntimes(workspaceId) ?? [],
                execRegistry?.availableRuntimeTargets(workspaceId),
            );
            await this.#classifyProviderAttempt(attempts, attempts.attemptId, attempts.split, attempts.currentEmissionAttempt, false);
        } else {
            await attempts.modelCall.fail(
                failure,
                err instanceof ProviderError ? err.capacity ?? null : null,
            );
            if (!capacityFailure) attempts.emissionAttempts = attempts.currentEmissionAttempt;
        }
        const evidence = this.requestEvidence(provider, request.packet, attempts.split, attempts.response);
        // {§emission-admission} — a ProviderError means no completed exchange exists.
        // Persist its exact RFC 9457 result before propagating it. Grammar transport
        // evidence exists only on completed responses ({§provider-instantiation}).
        // Cancellation is lifecycle truth, not a provider failure. Close the
        // attempted turn without inventing an assistant response, then let
        // runLoop/Daemon settle the exact 504/499 loop result.
        if (attempts.signal?.aborted) {
            const status = attempts.signal.reason === LOOP_TIMEOUT_REASON ? 504 : 499;
            await this.#recordInference({ workspaceId, sessionId, loopId, turnId, evidence });
            await Turn.complete(this.#db, turnId, status);
            throw err;
        }
        const recorded = await this.#problems.record({
            sessionId,
            loopId,
            turnId,
            sequence: request.nextActionIndex,
            origin: "_plurnk",
            source: "provider",
            result: failure,
            ...(attempts.parked ? { attrs: { parked: true } } : {}),
        });
        // The provider call was attempted, but no completed exchange exists.
        // Persist the exact request half and failure status; omitting assistant
        // is materially different from fabricating an empty model turn.
        await this.#recordInference({ workspaceId, sessionId, loopId, turnId, evidence });
        await Turn.complete(this.#db, turnId, attempts.parked ? 202 : recorded.result.status);
        const { emissionAttempts } = attempts;
        if (attempts.parked) {
            // {§engine-rails} — the recovery budget is spent: the loop parks exactly like a
            // [202] wait and resumes on the next prompt or wake; the failure stays durable.
            const recoverable = await SessionOwners.interactive(this.#db, loopId);
            this.#notices.push(workspaceId, sessionId, loopId, {
                source: "engine:provider",
                kind: "provider_unavailable",
                level: "error",
                message: `${recorded.result.problem?.title ?? "Provider failure"}: provider unavailable; ${recoverable ? "the loop is parked and resumes on the next prompt or wake" : "nobody attends the session's owner, so the loop ends here"}.`,
            });
            return turnResult(request, 202, { providerParked: true, providerFailure: recorded.result, emissionAttempts });
        }
        if (capacityFailure) {
            return turnResult(request, recorded.result.status, { capacityHardStop: true, capacityFailure: recorded.result, emissionAttempts });
        }
        if (err instanceof ProviderError && (err.kind === "invalid_response" || err.kind === "generation_failed")) {
            // {§engine-rails} Contract Strikes: the provider violated its response contract, or
            // ended generation with an error ({§provider-failure-normalization}). The failure is durable
            // and the turn is complete; the strike rail — never an instant loop death — rules whether
            // the streak ends it.
            args.onDispatch?.(recorded.id);
            await args.onSettled?.(recorded.id);
            return turnResult(request, recorded.result.status, {
                outcomes: [{ op: null, status: recorded.result.status, problemType: recorded.result.problem?.type ?? null }],
                fingerprint: `provider-contract-violation:${turnId}`,
                providerFailure: recorded.result,
                emissionAttempts,
            });
        }
        throw new OperationFailureError(recorded.result, { cause: err });
    }

    // Inference evidence for a turn without an admitted exchange: the exact request
    // half, the last attempt's metadata when one exists, the provider's own model otherwise.
    requestEvidence(provider: Provider, packet: RequestPacket, split: SplitProviderResponse | undefined, response: ProviderAttempt | undefined): InferenceEvidence {
        return {
            packet: StoredPacket.stringify(packet),
            sections: StoredPacket.sections(packet),
            usageCurationBudget: this.#packets.curationBudgetFor(packet),
            finishReason: split?.callMetadata.finishReason ?? null,
            model: split?.callMetadata.model ?? provider.model,
            meta: JSON.stringify(response?.meta ?? {}),
        };
    }
}
