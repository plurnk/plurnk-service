import { Validator, type BareStatement, type JsonSchema } from "@plurnk/plurnk-contracts";
import { type ExtensionAttributionContext } from "@plurnk/plurnk-meta";
import { resolveModel } from "@plurnk/plurnk-models";
import type { Db } from "../sql/Db.ts";
import { randomUUID } from "node:crypto";
import Results, { type SchemeResult } from "../sql/results.ts";
import { observed } from "../observe/spans.ts";
import { genAiRequestName, genAiRequestOptions, settleGenAiResponse } from "../observe/genai.ts";
import { PROVIDER_CALLS, recordCounter } from "../observe/metrics.ts";
import ModelCall, { ModelCallPersistenceError, ProviderAccountingIntegrityError } from "./ModelCall.ts";
import type { Provider, ProviderCallAttribution, ProviderCallKind } from "@plurnk/plurnk-providers";
import { ProviderError } from "@plurnk/plurnk-providers";
import ProviderInstantiate from "./ProviderInstantiate.ts";
import type { BareBatchResult } from "./TurnRunner.ts";
import type NoticeChannel from "../packet/NoticeChannel.ts";
import ProviderRecovery from "./ProviderRecovery.ts";
import { setTimeout as delay } from "node:timers/promises";

type Notice = Parameters<NoticeChannel["push"]>[3];

export default class BareBatchRunner {
    readonly #db: Db;
    readonly #providerAttributions: (provider: Provider, context: ExtensionAttributionContext) => string[];
    readonly #providerFailure: (error: unknown, signal: AbortSignal | undefined) => SchemeResult;
    readonly #resolveCallAttribution: (args: {
        readonly provider: Provider;
        readonly loopId: number;
        readonly turnId: number;
        readonly callKind: ProviderCallKind;
    }) => Promise<ProviderCallAttribution | undefined>;

    constructor({ db, providerAttributions, providerFailure, resolveCallAttribution }: {
        db: Db;
        providerAttributions: (provider: Provider, context: ExtensionAttributionContext) => string[];
        providerFailure: (error: unknown, signal: AbortSignal | undefined) => SchemeResult;
        resolveCallAttribution: (args: {
            readonly provider: Provider;
            readonly loopId: number;
            readonly turnId: number;
            readonly callKind: ProviderCallKind;
        }) => Promise<ProviderCallAttribution | undefined>;
    }) {
        this.#db = db;
        this.#providerAttributions = providerAttributions;
        this.#providerFailure = providerFailure;
        this.#resolveCallAttribution = resolveCallAttribution;
    }

    async runBareBatch({
        statements,
        preparePrompt,
        provider,
        turnId,
        workspaceId,
        loopId,
        loopSequence,
        turnSequence,
        signal,
        notice,
    }: {
        statements: readonly BareStatement[];
        preparePrompt: (statement: BareStatement) => Promise<{ prompt: string; outputSchema?: JsonSchema } | { result: SchemeResult }>;
        provider: Provider;
        turnId: number;
        workspaceId: number;
        sessionId: number;
        loopId: number;
        loopSequence: number;
        turnSequence: number;
        signal: AbortSignal | undefined;
        notice: (notice: Notice) => void;
    }): Promise<BareBatchResult[]> {
        const inputs: Array<{ statement: BareStatement } & ({ prompt: string; outputSchema?: JsonSchema } | { result: SchemeResult })> = [];
        for (const statement of statements) {
            signal?.throwIfAborted();
            inputs.push({ statement, ...await preparePrompt(statement) });
        }
        signal?.throwIfAborted();
        // {§operator-config-workspace-settings} — every isolated call spends the session tree's budget; a
        // batch stops opening calls at the ceiling instead of spending past it in one turn.
        const budget = await this.#db.lifecycle_tree_budget.get<{ root_loop_id: number | null; max_turns: number | null; count: number }>({ loop_id: loopId });
        if (budget === undefined || budget.max_turns === null) throw new Error(`loop ${loopId} has no root loop to own its turn ceiling`);
        const ceiling = budget.max_turns;
        let spent = budget.count;
        const exhausted = (): SchemeResult | null => ceiling >= 0 && spent >= ceiling
            ? Results.failure(
                "engine:rails",
                "max-turns",
                429,
                `The configured turn ceiling (${ceiling}) is exhausted: ${spent} model calls across the session tree; this bare made no call.`,
                {},
                { maximumTurns: ceiling, treeModelCalls: spent, stage: "loop", retryable: false },
            )
            : null;
        const prepared: Array<{
            statement: BareStatement;
        } & ({ result: SchemeResult } | {
            prompt: string;
            outputSchema?: JsonSchema;
            modelCall: ModelCall;
            providerSessionId: string;
            callAttribution: ProviderCallAttribution | undefined;
        })> = [];
        for (const input of inputs) {
            if ("result" in input) {
                prepared.push(input);
                continue;
            }
            const { statement, prompt, outputSchema } = input;
            if (outputSchema !== undefined) {
                const providerId = ProviderInstantiate.providerIdOf(provider);
                const catalogStructuredOutput =
                    provider.structuredOutput !== undefined
                        ? provider.structuredOutput
                        : providerId !== undefined
                          ? resolveModel(providerId, provider.model)?.info.structuredOutput
                          : undefined;
                if (catalogStructuredOutput === false) {
                    const selector =
                        providerId !== undefined && providerId.length > 0
                            ? `${providerId}/${provider.model}`
                            : provider.model;
                    prepared.push({
                        statement,
                        result: Results.failure(
                            "providers",
                            "structured-output-unsupported",
                            422,
                            `Model '${selector}' declares structuredOutput: false in the model catalog and cannot execute bare with schema; work sessions validate outputSchema via done #json on any tool-calling model.`,
                            {},
                            {
                                operation: "bare",
                                model: selector,
                                retryable: false,
                            },
                        ),
                    });
                    continue;
                }
            }
            const refused = exhausted();
            if (refused !== null) {
                prepared.push({ statement, result: refused });
                continue;
            }
            const providerSessionId = randomUUID();
            const attributionContext: ExtensionAttributionContext = Object.freeze({
                workspaceId: String(workspaceId),
                sessionId: providerSessionId,
                loop: loopSequence,
                turn: turnSequence,
                attempt: 1,
            });
            const attributions = this.#providerAttributions(provider, attributionContext);
            const callAttribution = await this.#resolveCallAttribution({
                provider,
                loopId,
                turnId,
                callKind: "bare",
            });
            const modelCall = await ModelCall.open(this.#db, {
                turnId,
                kind: "bare",
                attributions,
                model: provider.model,
            });
            spent += 1;
            prepared.push({
                statement,
                prompt,
                ...(outputSchema === undefined ? {} : { outputSchema }),
                modelCall,
                providerSessionId,
                callAttribution,
            });
        }

        const settlements = await Promise.allSettled(prepared.map(async (item) => {
            if ("result" in item) return { ...item, modelCallId: null };
            const { statement, prompt, outputSchema, providerSessionId } = item;
            let { modelCall, callAttribution } = item;
            // {§engine-rails} — an isolated call takes the loop's recovery: each re-issue is its
            // own model call on the ledger, under the same window and backoff as the loop's inference.
            const recovery = { budget: ProviderRecovery.budget(), backoff: ProviderRecovery.backoff(), startedAt: null as number | null, failures: 0 };
            for (let attempt = 1; ; attempt += 1) {
                try {
                    signal?.throwIfAborted();
                    const call = modelCall;
                    const response = await observed(
                        genAiRequestName(provider.model),
                        { model: provider.model, attempt, kind: "bare" },
                        async (span) => {
                            try {
                                const generated = await provider.generate({
                                    messages: [{ role: "user", content: prompt }],
                                    sessionId: providerSessionId,
                                    workspaceId: String(workspaceId),
                                    signal,
                                    observeRequest: call.observeRequest,
                                    callKind: "bare",
                                    ...(outputSchema === undefined ? {} : { outputSchema }),
                                    ...(callAttribution === undefined ? {} : { attribution: callAttribution }),
                                });
                                call.assertAccounting(generated.accounting);
                                recordCounter(PROVIDER_CALLS, {
                                    model: provider.model,
                                    attempt,
                                    status: "resolved",
                                });
                                span.setAttribute("status", "resolved");
                                settleGenAiResponse(span, generated);
                                return generated;
                            } catch (error) {
                                if (error instanceof ProviderError) {
                                    call.assertAccounting(error.accounting);
                                }
                                throw error;
                            }
                        },
                        genAiRequestOptions(
                            ProviderInstantiate.providerIdOf(provider) ?? "other",
                            provider.model,
                        ),
                    );
                    let bareResultPayload: { content: string; mimetype: string; data?: unknown } = {
                        content: response.assistant.content,
                        mimetype: "text/plain",
                    };
                    if (outputSchema !== undefined) {
                        const providerId = ProviderInstantiate.providerIdOf(provider) ?? "provider";
                        let parsed: unknown;
                        try {
                            parsed = JSON.parse(response.assistant.content);
                        } catch (cause) {
                            const msg = cause instanceof Error ? cause.message : "malformed JSON";
                            throw new ProviderError(
                                providerId,
                                "invalid_response",
                                `bare response is not valid JSON for the requested schema (${msg}).`,
                                {
                                    accounting: response.accounting,
                                    capacity: response.capacity,
                                    attempt: response,
                                },
                            );
                        }
                        const validation = Validator.validateOutputSchemaInstance(outputSchema, parsed);
                        if (!validation.valid) {
                            const summary = validation.issues
                                .slice(0, 5)
                                .map((issue) => `${issue.path}: ${issue.message}`)
                                .join("; ");
                            throw new ProviderError(
                                providerId,
                                "invalid_response",
                                `bare response does not satisfy the requested schema (${summary}).`,
                                {
                                    accounting: response.accounting,
                                    capacity: response.capacity,
                                    attempt: response,
                                    extensions: { issues: validation.issues },
                                },
                            );
                        }
                        bareResultPayload = {
                            content: JSON.stringify(parsed, null, 2),
                            mimetype: "application/json",
                            data: parsed,
                        };
                    }
                    await modelCall.observeResponse(response);
                    if (recovery.failures > 0) {
                        notice({ source: "engine:provider", kind: "provider_recovered", level: "info", message: "The isolated call answered after retrying." });
                    }
                    return {
                        statement,
                        modelCallId: modelCall.id,
                        result: Results.assert({
                            status: 200,
                            ...bareResultPayload,
                        }),
                    };
                } catch (error) {
                    if (error instanceof ModelCallPersistenceError || error instanceof ProviderAccountingIntegrityError) {
                        throw error;
                    }
                    const failure = this.#providerFailure(error, signal);
                    if (error instanceof ProviderError && error.attempt !== undefined) {
                        await modelCall.observeResponse(error.attempt, failure);
                    } else {
                        await modelCall.fail(failure);
                    }
                    const recoverable = error instanceof ProviderError && ProviderRecovery.RECOVERABLE.has(error.kind) && signal?.aborted !== true;
                    if (!recoverable) return { statement, modelCallId: modelCall.id, result: failure };
                    recovery.startedAt ??= Date.now();
                    const elapsed = Date.now() - recovery.startedAt;
                    if (elapsed >= recovery.budget) return { statement, modelCallId: modelCall.id, result: failure };
                    recovery.failures += 1;
                    const wait = ProviderRecovery.wait(recovery.backoff, recovery.failures);
                    notice({
                        source: "engine:provider",
                        kind: "provider_unavailable",
                        level: "warn",
                        message: `${failure.problem?.title ?? "Provider failure"}: provider unavailable; re-issuing the isolated call.`,
                    });
                    // An abort during the wait re-enters generate, which refuses on the aborted signal.
                    await delay(wait, undefined, { signal }).catch(() => undefined);
                    const attributions = this.#providerAttributions(provider, Object.freeze({
                        workspaceId: String(workspaceId),
                        sessionId: providerSessionId,
                        loop: loopSequence,
                        turn: turnSequence,
                        attempt: attempt + 1,
                    }));
                    if (exhausted() !== null) return { statement, modelCallId: modelCall.id, result: failure };
                    callAttribution = await this.#resolveCallAttribution({
                        provider,
                        loopId,
                        turnId,
                        callKind: "bare",
                    });
                    spent += 1;
                    modelCall = await ModelCall.open(this.#db, { turnId, kind: "bare", attributions, model: provider.model });
                }
            }
        }));

        const internalFailure = settlements.find(
            (settlement): settlement is PromiseRejectedResult => settlement.status === "rejected",
        );
        if (internalFailure !== undefined) throw internalFailure.reason;
        signal?.throwIfAborted();
        return settlements.filter((settlement) => settlement.status === "fulfilled").map(({ value }) => value);
    }

}
