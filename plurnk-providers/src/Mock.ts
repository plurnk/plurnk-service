// Mock provider — reference implementation + test fixture.
//
// Dual purpose: (a) plurnk-service intg suite uses it for deterministic
// engine tests; (b) worked example for sibling authors implementing the
// Provider contract. Production providers don't expose the `ops` escape
// hatch — that's an intg-only convenience.

import { chatMessageText } from "./types.ts";
import type { AttributionHeaderField, InputModality, ChatMessage, FinishReason, InferenceLaneAcquireOptions, InferenceLaneLease, PromptTokenMeasurement, Provider, ProviderAssistant, ProviderCallAttribution, ProviderCallKind, ProviderCost, ProviderReplayIdentity, ProviderRequestAccounting, ProviderRequestCapacity, ProviderResponse, ProviderToolCall, ProviderUsage } from "./types.ts";
import type InferenceAdmission from "./InferenceAdmission.ts";
import { resolveGenerationEnvelopeFromEnv } from "./env.ts";
import { EFFORTS, Validator, type Effort } from "@plurnk/plurnk-contracts";
import { validateProviderRequestAccounting } from "./accounting.ts";
import { ProviderError } from "./errors.ts";
import { assessRequestCapacity, effectiveInputCapacity, effectiveInputWall, effectiveOutputBudget, effectiveReasoningBudget } from "./capacity.ts";

type MockToolCall = {
    readonly index?: number;
    readonly id?: string;
    readonly type?: string;
    readonly name: string;
    readonly arguments: Record<string, unknown> | string;
    readonly thoughtSignature?: string;
};

export type MockAssistant = {
    content: string;
    reasoning: string | null;
    finishReason?: FinishReason;
    model?: string;
    toolCalls?: readonly MockToolCall[];
    ops?: unknown[];
};

export type MockResponse = {
    assistant: MockAssistant;
    assistantRaw?: unknown;
    // Partial — omitted fields fall back to the deliberate zero fixture.
    usage?: Partial<ProviderUsage>;
    cost?: ProviderCost;
};

// Returned shape: ProviderAssistant + pre-parsed ops visible for tests.
export type MockReturnedAssistant = ProviderAssistant & { ops?: unknown[] };
export type MockReturnedResponse = ProviderResponse & { assistant: MockReturnedAssistant };

const MOCK_USAGE: ProviderUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
};
type MockGenerateArgs = Omit<Parameters<Provider["generate"]>[0], "sessionId"> & { sessionId?: string };

export default class Mock implements Provider {
    #contextWindow: number | null;
    #inputModalities: ReadonlySet<InputModality>;
    // Every request as received, newest last — the witness for what reached the provider.
    readonly received: ChatMessage[][] = [];
    readonly receivedAttribution: (ProviderCallAttribution | undefined)[] = [];
    readonly receivedCallKinds: (ProviderCallKind | undefined)[] = [];
    readonly receivedOutputSchemas: (Readonly<Record<string, unknown>> | undefined)[] = [];
    readonly #attributionHeaders: ReadonlySet<AttributionHeaderField> | undefined;
    #outputBudget: number | null;
    #outputFloor: number | null;
    #reasoningBudget: number | null;
    #temperature: number | null | undefined;
    #seed: number | undefined;
    readonly #structuredOutput: boolean | undefined;
    readonly #replayIdentity: ProviderReplayIdentity | undefined;
    #queue: MockResponse[];
    readonly #inferenceAdmission: InferenceAdmission | undefined;
    readonly #laneBurstMs: number;
    readonly #laneHandoffMs: number;
    readonly #onBeforeResponse: ((args: { readonly messages: ChatMessage[]; readonly sessionId?: string; readonly signal?: AbortSignal }) => Promise<void> | void) | undefined;

    // {§provider-configuration} Mock resolves the same generation
    // envelope as a real provider, but tolerates absent policy because it is
    // also the universal test fixture. No output budget means its context
    // window alone cannot determine an input capacity; no output floor, no
    // input wall ({§provider-capacity-admission}). Mock has no alias identity, so it
    // reads the bare knobs.
    constructor({
        contextWindow,
        responses,
        inputModalities = [],
        temperature,
        seed,
        structuredOutput,
        replayIdentity,
        inferenceAdmission,
        laneBurstMs = 0,
        laneHandoffMs = 0,
        attributionHeaders,
        onBeforeResponse,
    }: {
        contextWindow: number | null;
        responses: MockResponse[];
        inputModalities?: Iterable<InputModality>;
        temperature?: number | null;
        seed?: number;
        structuredOutput?: boolean;
        replayIdentity?: ProviderReplayIdentity;
        inferenceAdmission?: InferenceAdmission;
        laneBurstMs?: number;
        laneHandoffMs?: number;
        attributionHeaders?: Iterable<AttributionHeaderField>;
        onBeforeResponse?: (args: { readonly messages: ChatMessage[]; readonly sessionId?: string; readonly signal?: AbortSignal }) => Promise<void> | void;
    }) {
        this.#contextWindow = contextWindow;
        this.#inputModalities = new Set(inputModalities);
        const envelope = resolveGenerationEnvelopeFromEnv(process.env, contextWindow);
        this.#outputBudget = envelope.outputBudget;
        this.#outputFloor = envelope.outputFloor;
        this.#reasoningBudget = envelope.reasoningBudget;
        this.#temperature = temperature;
        this.#seed = seed;
        this.#structuredOutput = structuredOutput;
        this.#replayIdentity = replayIdentity;
        this.#queue = [...responses];
        this.#inferenceAdmission = inferenceAdmission;
        this.#laneBurstMs = laneBurstMs;
        this.#laneHandoffMs = laneHandoffMs;
        this.#attributionHeaders = attributionHeaders === undefined ? undefined : new Set(attributionHeaders);
        this.#onBeforeResponse = onBeforeResponse;
    }

    get contextWindow(): number | null { return this.#contextWindow; }
    get inputModalities(): ReadonlySet<InputModality> { return this.#inputModalities; }
    get maxInputTokens(): number | null { return null; }
    get maxOutputTokens(): number | null { return null; }
    get outputBudget(): number | null { return this.#outputBudget; }
    get outputFloor(): number | null { return this.#outputFloor; }
    get reasoningBudget(): number | null { return this.#reasoningBudget; }
    get supportedEfforts(): readonly Effort[] { return EFFORTS; }
    get inputCapacity(): number | null {
        return effectiveInputCapacity({
            contextWindow: this.#contextWindow,
            maxInputTokens: this.maxInputTokens,
            outputBudget: this.#outputBudget,
        });
    }
    get inputWall(): number | null {
        return effectiveInputWall({
            contextWindow: this.#contextWindow,
            maxInputTokens: this.maxInputTokens,
            outputFloor: this.#outputFloor,
        });
    }
    get model(): string { return "mock"; }
    get replayIdentity(): ProviderReplayIdentity | undefined { return this.#replayIdentity; }
    get temperature(): number | null | undefined { return this.#temperature; }
    get seed(): number | undefined { return this.#seed; }
    get structuredOutput(): boolean | undefined { return this.#structuredOutput; }
    get laneGate(): unknown { return this.#inferenceAdmission; }
    get attributionHeaders(): ReadonlySet<AttributionHeaderField> | undefined { return this.#attributionHeaders; }

    async acquireLane(options?: InferenceLaneAcquireOptions): Promise<InferenceLaneLease> {
        if (this.#inferenceAdmission === undefined) {
            options?.signal?.throwIfAborted();
            let active = true;
            return {
                gate: undefined,
                get active(): boolean { return active; },
                release(): void { active = false; },
                handoff() {
                    active = false;
                    return { gate: undefined, yield(): void {} };
                },
                async suspend(during, signal): Promise<void> {
                    active = false;
                    await during();
                    signal?.throwIfAborted();
                    active = true;
                },
            };
        }
        return this.#inferenceAdmission.acquire({
            sessionId: options?.sessionId,
            model: options?.model ?? this.model,
            signal: options?.signal,
            onQueueChange: options?.onQueueChange,
            burstMs: this.#laneBurstMs,
            handoffMs: this.#laneHandoffMs,
        });
    }

    // Mock's deliberately simple vocabulary defines each two content code units
    // as one token and has no hidden request framing. This is exact for the mock,
    // unlike a production adapter applying the same arithmetic to an unknown model.
    async countPromptTokens(messages: readonly ChatMessage[]): Promise<PromptTokenMeasurement> {
        return {
            kind: "exact",
            tokens: messages.reduce((sum, message) => sum + Math.ceil(chatMessageText(message).length / 2), 0),
            source: "mock:chars2",
        };
    }

    async assessRequestCapacity(
        messages: readonly ChatMessage[],
        maxOutputTokens?: number,
    ): Promise<ProviderRequestCapacity> {
        const outputBudget = effectiveOutputBudget({
            requested: maxOutputTokens,
            configured: this.#outputBudget,
            maxOutputTokens: null,
            contextWindow: this.#contextWindow,
        });
        const reasoningBudget = effectiveReasoningBudget({
            configured: this.#reasoningBudget,
            outputBudget,
        });
        return assessRequestCapacity({
            contextWindow: this.#contextWindow,
            maxInputTokens: null,
            maxOutputTokens: null,
            outputBudget,
            outputFloor: this.#outputFloor,
            reasoningBudget,
            measurement: await this.countPromptTokens(messages),
        });
    }

    async generate({ messages, sessionId, maxOutputTokens, signal, observeRequest, observeReasoning, callKind, outputSchema, attribution, laneLease, capacity: preflightCapacity }: MockGenerateArgs): Promise<MockReturnedResponse> {
        // Honor abort before consuming the queue — an aborted call makes no
        // "wire call" and must not exhaust a queued response
        // ({§provider-failure-normalization}).
        signal?.throwIfAborted();
        if (outputSchema !== undefined) {
            if (callKind !== "bare") {
                throw new TypeError("generate: outputSchema is supported only when callKind is 'bare'");
            }
            const checked = Validator.validateOutputSchemaDefinition(outputSchema);
            if (!checked.ok) {
                throw new TypeError(`generate: invalid outputSchema: ${checked.detail}`);
            }
        }
        const admission = this.#inferenceAdmission;
        const ownsLease = admission !== undefined
            && !(laneLease?.active && laneLease.gate === admission);
        const activeLease = ownsLease
            ? await admission.acquire({ sessionId, model: this.model, signal, burstMs: 0, handoffMs: 0 })
            : undefined;
        try {
        signal?.throwIfAborted();
        if (this.#onBeforeResponse !== undefined) {
            await this.#onBeforeResponse({ messages, sessionId, signal });
            signal?.throwIfAborted();
        }
        this.received.push(messages.map((message) => ({ ...message })));
        this.receivedAttribution.push(attribution);
        this.receivedCallKinds.push(callKind);
        this.receivedOutputSchemas.push(outputSchema);
        const capacity = preflightCapacity ?? await this.assessRequestCapacity(messages, maxOutputTokens);
        if (capacity.decision === "reject") {
            throw new ProviderError("mock", "capacity_exceeded", "Mock request exceeds its input wall.", {
                capacity,
                extensions: { capacityStage: "preflight", capacity },
            });
        }
        const settle = await observeRequest?.({ provider: "provider:mock", model: this.model });
        const next = this.#queue.shift();
        if (next === undefined) {
            const accounting = validateProviderRequestAccounting({
                provider: "provider:mock",
                model: this.model,
                outcome: "error",
                cost: { kind: "unknown", reason: "mock provider exhausted before producing a response" },
            });
            await settle?.(accounting);
            throw new ProviderError(
                "mock",
                "invalid_response",
                "Mock provider exhausted: no more queued responses",
                { accounting: [accounting], capacity },
            );
        }
        const a = next.assistant;
        const usage: ProviderUsage = {
            ...MOCK_USAGE,
            ...next.usage,
        };
        const requestAccounting: ProviderRequestAccounting = validateProviderRequestAccounting({
            provider: "provider:mock",
            model: a.model ?? this.model,
            outcome: "response",
            usage,
            cost: next.cost ?? {
                kind: "estimated",
                amount: { amount: "0", currency: "USD" },
                source: "mock provider fixture",
            },
        });
        await settle?.(requestAccounting);
        const assistant: MockReturnedAssistant = {
            content: a.content,
            reasoning: a.reasoning,
            finishReason: a.finishReason ?? (a.toolCalls && a.toolCalls.length > 0 ? "tool_calls" : "stop"),
            model: a.model ?? "mock",
            ...(a.toolCalls !== undefined
                ? {
                    toolCalls: a.toolCalls.map((tc, index): ProviderToolCall => ({
                        index: tc.index ?? index,
                        id: tc.id ?? `mock_call_${index}`,
                        type: tc.type ?? "function",
                        name: tc.name,
                        arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments),
                        ...(tc.thoughtSignature !== undefined ? { thoughtSignature: tc.thoughtSignature } : {}),
                    })),
                }
                : {}),
            ...(a.ops !== undefined ? { ops: a.ops } : {}),
        };
        if (assistant.reasoning !== null && assistant.reasoning.length > 0) {
            observeReasoning?.(assistant.reasoning);
        }
        return {
            assistant,
            assistantRaw: next.assistantRaw ?? null,
            accounting: [requestAccounting],
            capacity,
        };
        } finally {
            if (activeLease?.active) activeLease.release();
        }
    }

    get remaining(): number { return this.#queue.length; }
}

export { MOCK_USAGE as mockDefaultUsage };
