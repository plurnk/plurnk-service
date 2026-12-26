import type { AttributionHeaderField, Provider, ProviderReplayIdentity, ProviderRequestAccounting, ProviderRequestCapacity, ProviderResponse, ChatMessage, PromptTokenMeasurement, InputModality, Effort, InferenceLaneAcquireOptions, InferenceLaneLease } from "./types.ts";
import { ProviderError, type ProviderErrorKind } from "./errors.ts";
import { emitWarningOnce } from "./warnings.ts";
import { assertPromptTokenMeasurement } from "./promptTokens.ts";
import Meta, {
    type ExtensionAttribution,
    type ExtensionAttributionContext,
} from "@plurnk/plurnk-meta";
import { WIRE_FLEX_MARGIN, effectiveInputCapacity, effectiveInputWall, effectiveOutputBudget, effectiveOutputFloor, effectiveReasoningBudget, flexedResponseMax, requestCapacityDecision } from "./capacity.ts";

// A backend-AVAILABILITY failure: the sub-provider already exhausted its OWN
// transient retries before throwing one of these, so re-hitting the same
// backend is pointless - a sibling may still serve, so the pool overflows to it.
// Auth/quota/content kinds are deliberately absent: a peer backend fails them
// identically, and failing over would only multiply the damage (and the spend).
const OVERFLOW_KINDS: ReadonlySet<ProviderErrorKind> = new Set(["network_failure", "server_error", "rate_limit", "deadline_exceeded"]);

// Pool - fronts N INTERCHANGEABLE backends as one Provider. This is CAPACITY, not
// blend: the mechanism (round-robin across sessions, sticky within a session for
// KV-cache reuse, overflow to a healthy sibling) is public and lives here; the
// blend/escalation DECISION (which SKU, when to switch models) stays the
// consumer's, one level up, by choosing WHICH pool to call. Backends MUST be
// interchangeable - same served model, compatible window - so the pool presents ONE
// honest Provider surface instead of pretending N models are one
// ({§provider-interface}).
//
// Affinity is the load-bearing part. A session's turns stick to one backend so its
// stable prompt prefix keeps hitting the same KV cache; scattering a session across
// backends shreds the prefix cache. It is the same slot-affinity pattern one
// level up: session -> slot within a llama-server becomes session -> backend across a
// fleet - round-robin ACROSS sessions, sticky WITHIN one.
export default class Pool implements Provider {
    readonly #backends: readonly Provider[];
    readonly #affinity = new Map<string, number>(); // sessionId -> backend index; sticky, LRU-bounded
    readonly #cap: number;                            // LRU ceiling on the affinity map
    #next = 0;                                        // round-robin cursor for NEW sessions
    readonly #floor: Provider;                        // the min-window backend: the safe context floor

    // Optional exact tokenizer: present iff every backend exposes one (same
    // vocab, since interchangeable). Delegated; absent when the fleet can't.
    readonly tokenize?: (text: string) => Promise<number[]>;
    readonly attributions?: (context: ExtensionAttributionContext) => ExtensionAttribution;

    constructor(backends: readonly Provider[]) {
        if (backends.length === 0) throw new Error("Pool: at least one backend is required");
        // Homogeneity is a CONTRACT, not a hope: interchangeable backends share a
        // served identity. A heterogeneous "pool" is the consumer's per-turn
        // SELECTION job, not this primitive - fail at construction, never mid-turn.
        const model = backends[0].model;
        const mixed = backends.find((b) => b.model !== model);
        if (mixed !== undefined) throw new Error(`Pool: backends must be interchangeable, got mixed models "${model}" and "${mixed.model}" - heterogeneous blend is the consumer's selection, not a pool`);
        this.#backends = backends;
        this.#cap = backends.length * 8;

        // The exposed window is the SAFE FLOOR across backends (a packet that fits the
        // smallest fits all). Every other capacity fact aggregates independently
        // below. ANY unknown (null) window makes the pool null - a session might
        // route to it, and the consumer must not improvise a cap
        // ({§model-fact-resolution}).
        const anyUnknown = backends.find((b) => b.contextWindow === null);
        this.#floor = anyUnknown ?? backends.reduce((lo, b) => (b.contextWindow! < lo.contextWindow! ? b : lo));
        if (new Set(backends.map((b) => b.contextWindow)).size > 1) {
            emitWarningOnce(
                `Pool: backends report different context windows (${backends.map((b) => b.contextWindow).join(", ")}); using the safe floor ${this.#floor.contextWindow}. Interchangeable backends should match.`,
                "PLURNK_POOL_WINDOW_DRIFT",
            );
        }

        // tokenize is a per-instance optional method; expose it iff the whole fleet has it.
        if (backends.every((b) => typeof b.tokenize === "function")) this.tokenize = (text) => this.#backends[0].tokenize!(text);
        if (backends.some((backend) => typeof backend.attributions === "function")) {
            this.attributions = (context) => Meta.composeAttributions(
                ...backends.map((backend) => backend.attributions?.(context) ?? []),
            );
        }
    }

    // --- Provider surface: interchangeable backends collapse to one honest face ---

    get model(): string { return this.#backends[0].model; }
    get replayIdentity(): ProviderReplayIdentity | undefined {
        const first = this.#backends[0].replayIdentity;
        if (first === undefined) return undefined;
        return this.#backends.every(
            (b) =>
                b.replayIdentity?.api === first.api &&
                b.replayIdentity?.provider === first.provider &&
                b.replayIdentity?.model === first.model,
        )
            ? first
            : undefined;
    }
    get contextWindow(): number | null { return this.#floor.contextWindow; }
    // {§provider-interface} — a pool accepts a modality only when every backend does.
    get inputModalities(): ReadonlySet<InputModality> {
        const [first, ...rest] = this.#backends.map((backend) => backend.inputModalities);
        return new Set([...(first ?? [])].filter((modality) => rest.every((set) => set.has(modality))));
    }
    #minimumKnown(project: (provider: Provider) => number | null): number | null {
        const values = this.#backends.map(project);
        return values.every((value): value is number => value !== null) ? Math.min(...values) : null;
    }
    get maxInputTokens(): number | null { return this.#minimumKnown((provider) => provider.maxInputTokens); }
    get maxOutputTokens(): number | null { return this.#minimumKnown((provider) => provider.maxOutputTokens); }
    get outputBudget(): number | null { return this.#minimumKnown((provider) => provider.outputBudget); }
    get outputFloor(): number | null { return this.#minimumKnown((provider) => provider.outputFloor); }
    get reasoningBudget(): number | null { return this.#minimumKnown((provider) => provider.reasoningBudget); }
    get supportedEfforts(): readonly Effort[] {
        return this.#backends[0].supportedEfforts.filter((policy) =>
            this.#backends.every((provider) => provider.supportedEfforts.includes(policy)));
    }
    get inputCapacity(): number | null { return this.#minimumKnown((provider) => provider.inputCapacity); }
    get inputWall(): number | null { return this.#minimumKnown((provider) => provider.inputWall); }

    // Served id / capabilities aggregate CONSERVATIVELY: a session could land on any
    // backend, so claim `requiresOutputBudget` if ANY does (bring a cap if even one backend needs it).
    get servedModel(): string | undefined {
        const s = this.#backends[0].servedModel;
        return this.#backends.every((b) => b.servedModel === s) ? s : undefined;
    }
    get temperature(): number | null | undefined {
        const t = this.#backends[0].temperature;
        return this.#backends.every((b) => b.temperature === t) ? t : undefined;
    }
    get seed(): number | undefined {
        const s = this.#backends[0].seed;
        return this.#backends.every((b) => b.seed === s) ? s : undefined;
    }
    get requiresOutputBudget(): boolean | undefined {
        return this.#backends.some((b) => b.requiresOutputBudget === true) ? true : undefined;
    }
    get structuredOutput(): boolean | undefined {
        if (this.#backends.some((b) => b.structuredOutput === false)) return false;
        if (this.#backends.every((b) => b.structuredOutput === true)) return true;
        return undefined;
    }
    get attributionHeaders(): ReadonlySet<AttributionHeaderField> | undefined {
        if (this.#backends.every((b) => b.attributionHeaders === undefined)) return undefined;
        return new Set(this.#backends.flatMap((b) => [...(b.attributionHeaders ?? [])]));
    }

    async acquireLane(options?: InferenceLaneAcquireOptions): Promise<InferenceLaneLease> {
        const idx = options?.sessionId !== undefined && options.sessionId.length > 0
            ? this.#route(options.sessionId)
            : 0;
        const backend = this.#backends[idx];
        if (backend.acquireLane !== undefined) {
            return backend.acquireLane(options);
        }
        options?.signal?.throwIfAborted();
        let active = true;
        return {
            gate: backend.laneGate,
            get active(): boolean { return active; },
            release(): void { active = false; },
            handoff() {
                active = false;
                return { gate: backend.laneGate, yield(): void {} };
            },
            async suspend(during, signal): Promise<void> {
                active = false;
                await during();
                signal?.throwIfAborted();
                active = true;
            },
        };
    }

    async countPromptTokens(
        messages: readonly ChatMessage[],
        signal?: AbortSignal,
        laneLease?: InferenceLaneLease,
    ): Promise<PromptTokenMeasurement> {
        const measurements = await Promise.all(this.#backends.map(async (backend) =>
            assertPromptTokenMeasurement(
                await backend.countPromptTokens(messages, signal, laneLease),
                `Pool backend ${backend.model}`,
            )));
        const sources = [...new Set(measurements.map(({ source }) => source))].join(",");
        const unavailable = measurements.find((measurement) => measurement.kind === "unavailable");
        if (unavailable?.kind === "unavailable") {
            return {
                kind: "unavailable",
                source: `pool:${sources}`,
                detail: `at least one interchangeable backend cannot measure the request: ${unavailable.detail}`,
            };
        }
        const available = measurements.filter(
            (measurement): measurement is Exclude<PromptTokenMeasurement, { readonly kind: "unavailable" }> =>
                measurement.kind !== "unavailable",
        );
        const tokens = Math.max(...available.map((measurement) => measurement.tokens));
        const estimate = measurements.find((measurement) => measurement.kind === "estimate");
        if (estimate?.kind === "estimate") {
            return {
                kind: "estimate",
                tokens,
                source: `pool:${sources}`,
                detail: `at least one interchangeable backend has only an estimate: ${estimate.detail}`,
            };
        }
        const exact = available.every((measurement) => measurement.kind === "exact")
            && available.every((measurement) => measurement.tokens === tokens);
        return {
            kind: exact ? "exact" : "upper_bound",
            tokens,
            source: `pool:${sources}`,
        };
    }

    async assessRequestCapacity(
        messages: readonly ChatMessage[],
        maxOutputTokens?: number,
        signal?: AbortSignal,
        laneLease?: InferenceLaneLease,
    ): Promise<ProviderRequestCapacity> {
        const envelopes = this.#backends.map((provider) => {
            const outputBudget = effectiveOutputBudget({
                requested: maxOutputTokens,
                configured: provider.outputBudget,
                maxOutputTokens: provider.maxOutputTokens,
                contextWindow: provider.contextWindow,
            });
            const outputFloor = effectiveOutputFloor({ configured: provider.outputFloor, outputBudget });
            return {
                provider,
                outputBudget,
                outputFloor,
                reasoningBudget: effectiveReasoningBudget({
                    configured: provider.reasoningBudget,
                    outputBudget,
                }),
                inputCapacity: effectiveInputCapacity({
                    contextWindow: provider.contextWindow,
                    maxInputTokens: provider.maxInputTokens,
                    outputBudget,
                }),
                inputWall: effectiveInputWall({
                    contextWindow: provider.contextWindow,
                    maxInputTokens: provider.maxInputTokens,
                    outputFloor,
                }),
            };
        });
        const minimum = (values: readonly (number | null)[]): number | null =>
            values.every((value): value is number => value !== null) ? Math.min(...values) : null;
        const measurement = await this.countPromptTokens(messages, signal, laneLease);
        // {§provider-capacity-admission}: decided against the smallest member wall.
        const inputWall = minimum(envelopes.map((envelope) => envelope.inputWall));
        return {
            decision: requestCapacityDecision(inputWall, measurement),
            contextWindow: this.contextWindow,
            maxInputTokens: this.maxInputTokens,
            maxOutputTokens: this.maxOutputTokens,
            outputBudget: minimum(envelopes.map((envelope) => envelope.outputBudget)),
            outputFloor: minimum(envelopes.map((envelope) => envelope.outputFloor)),
            reasoningBudget: minimum(envelopes.map((envelope) => envelope.reasoningBudget)),
            inputCapacity: minimum(envelopes.map((envelope) => envelope.inputCapacity)),
            inputWall,
            // A pool spans members whose windows differ; it grants the reservation, bounded by each
            // member's remainder and never below its floor ({§provider-capacity-admission}).
            responseMax: minimum(envelopes.map(({ provider, outputBudget, outputFloor }) => flexedResponseMax({
                contextWindow: provider.contextWindow,
                maxOutputTokens: provider.maxOutputTokens,
                outputBudget,
                outputFloor,
                promptTokens: measurement.kind === "unavailable" ? null : measurement.tokens,
                margin: WIRE_FLEX_MARGIN,
                exact: false,
            }))),
            prompt: measurement,
        };
    }
    // --- dispatch ---

    async generate(args: Parameters<Provider["generate"]>[0]): Promise<ProviderResponse> {
        const { sessionId, signal } = args;
        if (sessionId === undefined || sessionId.length === 0) throw new Error("Pool.generate: sessionId is required - affinity keys on it");
        const tried = new Set<number>();
        const priorAccounting: ProviderRequestAccounting[] = [];
        let idx = this.#route(sessionId);
        let failover = false;
        for (;;) {
            tried.add(idx);
            try {
                const callArgs = failover ? { ...args, laneLease: undefined } : args;
                const response = await this.#backends[idx].generate(callArgs);
                return priorAccounting.length === 0
                    ? response
                    : { ...response, accounting: [...priorAccounting, ...response.accounting] };
            } catch (err) {
                if (signal?.aborted) {
                    if (err instanceof ProviderError) err.prependAccounting(priorAccounting);
                    throw err;
                }
                // Only a backend-AVAILABILITY failure overflows; auth/quota/content/
                // malformed fail the same on a peer, so they propagate.
                if (!(err instanceof ProviderError) || !OVERFLOW_KINDS.has(err.kind)) {
                    if (err instanceof ProviderError) err.prependAccounting(priorAccounting);
                    throw err;
                }
                const next = this.#nextUntried(tried);
                if (next === null) {
                    err.prependAccounting(priorAccounting);
                    throw err;
                }
                priorAccounting.push(...err.accounting);
                this.#affinity.set(sessionId, next); // re-stick: the session's cache moves with it
                idx = next;
                failover = true;
            }
        }
    }

    // Route a session to its affine backend, assigning a fresh one round-robin on
    // first sight. LRU-bounded so a long-lived daemon's map never grows unbounded -
    // an evicted-and-returning session simply re-pins (one cold prefill, worst case).
    #route(sessionId: string): number {
        const pinned = this.#affinity.get(sessionId);
        if (pinned !== undefined) {
            this.#affinity.delete(sessionId); // refresh LRU recency
            this.#affinity.set(sessionId, pinned);
            return pinned;
        }
        const idx = this.#next++ % this.#backends.length;
        if (this.#affinity.size >= this.#cap) {
            const oldest = this.#affinity.keys().next();
            if (oldest.done !== true) this.#affinity.delete(oldest.value);
        }
        this.#affinity.set(sessionId, idx);
        return idx;
    }

    #nextUntried(tried: Set<number>): number | null {
        for (let i = 0; i < this.#backends.length; i++) if (!tried.has(i)) return i;
        return null;
    }
}
