import {
    Validator,
    extractMessageId,
    isDefaultExteriorActor,
    isRecord,
    normalizeExteriorActorProfiles,
    parseExteriorActor,
    projectExteriorActorProfile,
    type ClientInteractionProjection,
    type ClientInteractionRequest,
    type ClientInteractionResolution,
    type ApplicationOwnerIdentity,
    type ExteriorActorProfile,
    type LoopGateSettledNotification,
} from "@plurnk/plurnk-contracts";
import type { Db } from "../sql/Db.ts";
import GracefulGateSuspendError from "./GracefulGateSuspendError.ts";
import SessionOwners from "./SessionOwners.ts";
import Results, { OperationFailureError } from "../sql/results.ts";

export interface RehydratableQuestionRow {
    readonly interactionId: number;
    readonly workspaceId: number;
    readonly sessionId: number;
    readonly sessionName?: string;
    readonly loopId: number;
    readonly turnId: number;
    readonly promptSource?: string | null;
    readonly recipient: string;
    readonly request: string;
    readonly targetActor?: string | null;
    readonly entryId: number;
    readonly pathname: string;
    readonly subscriptionId: number;
    readonly source: string | null;
}

export interface ClientInteractionPendingEvent extends ClientInteractionProjection {
    readonly workspaceId: number;
}

export type ClientInteractionSettledEvent = Extract<LoopGateSettledNotification, { readonly kind: "interaction" }> & {
    readonly workspaceId: number;
};

interface InteractionRow {
    readonly interactionId: number;
    readonly workspaceId: number;
    readonly sessionId: number;
    readonly sessionName?: string;
    readonly loopId: number;
    readonly turnId: number;
    readonly promptSource?: string | null;
    readonly recipient: string;
    readonly request: string;
    readonly targetActor?: string | null;
}

interface Settlement {
    readonly resolution?: ClientInteractionResolution;
    readonly rejection?: unknown;
    readonly message?: { readonly body: string; readonly source: string; readonly envelope: Readonly<Record<string, unknown>> };
}

interface InteractionWaiter {
    readonly request: ClientInteractionRequest;
    settle(settlement: Settlement): Promise<unknown>;
    suspend(): void;
}

const pendingFailure = (interactionId: number): OperationFailureError =>
    new OperationFailureError(Results.failure(
        "interaction:resolution",
        "interaction-not-pending",
        409,
        `Client interaction ${interactionId} is not pending.`,
        {},
        {
            interactionId,
            stage: "interaction-resolution",
            retryable: false,
        },
    ));

const unsupportedInteraction = (loopId: number, toolName: string): OperationFailureError =>
    new OperationFailureError(Results.failure(
        "interaction:request",
        "interaction-unsupported",
        501,
        `No recipient implements '${toolName}' for this session.`,
        {},
        {
            loopId,
            toolName,
            stage: "interaction-request",
            retryable: false,
        },
    ));

export default class ClientInteractions {
    readonly #db: Db;
    readonly #resolveCausalActors:
        | ((args: {
              readonly workspaceId: number;
              readonly sessionId: number;
              readonly loopId: number;
          }) => Promise<readonly ExteriorActorProfile[]>)
        | undefined;
    readonly #pending = new Map<number, InteractionWaiter>();
    readonly #registering = new Set<Promise<void>>();
    readonly #listeners: Array<(event: ClientInteractionPendingEvent) => void> = [];
    readonly #settledListeners: Array<(event: ClientInteractionSettledEvent) => void> = [];

    constructor(
        db: Db,
        options?: {
            readonly resolveCausalActors?: (args: {
                readonly workspaceId: number;
                readonly sessionId: number;
                readonly loopId: number;
            }) => Promise<readonly ExteriorActorProfile[]>;
        },
    ) {
        this.#db = db;
        this.#resolveCausalActors = options?.resolveCausalActors;
    }

    static #parseTargetActor(stored: string | null | undefined): ExteriorActorProfile | undefined {
        if (typeof stored !== "string" || stored.length === 0) return undefined;
        try {
            const parsed: unknown = JSON.parse(stored);
            const projected = projectExteriorActorProfile(parsed);
            return projected !== undefined && !isDefaultExteriorActor(projected.id) ? projected : undefined;
        } catch {
            return undefined;
        }
    }

    async #resolveTargetActor(ids: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly loopId: number;
    }): Promise<ExteriorActorProfile | undefined> {
        const openRows = await this.#db.client_interaction_loop_open_messages.all<{
            source: string | null;
            evidence: string;
        }>({
            workspace_id: ids.workspaceId,
            session_id: ids.sessionId,
            loop_id: ids.loopId,
        });
        const collected: ExteriorActorProfile[] = [];
        let sawUnattendedSource = false;
        for (const row of openRows) {
            let evidenceActor: unknown;
            try {
                const parsed: unknown = JSON.parse(row.evidence);
                if (isRecord(parsed)) evidenceActor = parsed.actor;
            } catch {
                evidenceActor = undefined;
            }
            const projected = projectExteriorActorProfile(evidenceActor);
            if (projected !== undefined && !isDefaultExteriorActor(projected.id)) {
                collected.push(projected);
                continue;
            }
            if (
                typeof row.source === "string" &&
                (row.source.startsWith("acp://") || row.source.startsWith("mcp://"))
            ) {
                const parsed = parseExteriorActor(row.source);
                if (parsed !== null && !isDefaultExteriorActor(parsed.id)) {
                    collected.push({
                        id: parsed.id,
                        handle: parsed.handle,
                        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
                    });
                    continue;
                }
            }
            if (!(typeof row.source === "string" && row.source.startsWith("session://"))) {
                sawUnattendedSource = true;
            }
        }
        let unique = normalizeExteriorActorProfiles(collected);
        if (unique.length === 0 && !sawUnattendedSource && this.#resolveCausalActors !== undefined) {
            const inherited = await this.#resolveCausalActors(ids).catch(() => []);
            unique = normalizeExteriorActorProfiles(inherited);
        }
        return unique.length === 1 ? unique[0] : undefined;
    }

    onPending(listener: (event: ClientInteractionPendingEvent) => void): void {
        this.#listeners.push(listener);
    }

    onSettled(listener: (event: ClientInteractionSettledEvent) => void): void {
        this.#settledListeners.push(listener);
    }

    // {§session-ownership} The session's owner, while it receives the tool.
    async recipient(sessionId: number, toolName: string): Promise<string | null> {
        const owner = await SessionOwners.read(this.#db, sessionId);
        return SessionOwners.receives(owner, toolName) ? owner.address : null;
    }

    async request(
        request: ClientInteractionRequest,
        ids: { workspaceId: number; sessionId: number; loopId: number; turnId: number; entryId?: number },
        signal?: AbortSignal,
    ): Promise<ClientInteractionResolution> {
        const exact = structuredClone(Validator.assertClientInteractionRequest(request));
        signal?.throwIfAborted();
        const registration = Promise.withResolvers<void>();
        this.#registering.add(registration.promise);
        let waiterPromise: Promise<ClientInteractionResolution>;
        try {
            const recipient = await this.recipient(ids.sessionId, exact.toolName);
            if (recipient === null) throw unsupportedInteraction(ids.loopId, exact.toolName);
            const targetActor = await this.#resolveTargetActor(ids);
            const inserted = await this.#db.client_interaction_insert.get<{
                id: number;
                promptSource?: string | null;
                sessionName?: string;
            }>({
                workspace_id: ids.workspaceId,
                session_id: ids.sessionId,
                loop_id: ids.loopId,
                turn_id: ids.turnId,
                recipient,
                request: JSON.stringify(exact),
                target_actor: targetActor === undefined ? null : JSON.stringify(targetActor),
            });
            if (inserted === undefined) {
                throw new Error(
                    `Client interaction coordinates do not identify one operation: session ${ids.sessionId}, loop ${ids.loopId}, turn ${ids.turnId}.`,
                );
            }
            const interactionId = inserted.id;
            if (ids.entryId !== undefined && exact.toolName === "question") {
                await this.#db.execution_record_interaction.run({
                    entry_id: ids.entryId,
                    interaction_id: interactionId,
                });
            }
            const originMessageId = extractMessageId(inserted.promptSource, inserted.sessionName);
            waiterPromise = this.#bindWaiter(
                interactionId,
                exact,
                recipient,
                ids,
                signal,
                true,
                originMessageId,
                targetActor,
            );
        } finally {
            this.#registering.delete(registration.promise);
            registration.resolve();
        }
        return waiterPromise;
    }

    rehydrate(row: RehydratableQuestionRow, signal?: AbortSignal): Promise<ClientInteractionResolution> {
        const parsed: unknown = JSON.parse(row.request);
        const exact = Validator.assertClientInteractionRequest(parsed);
        const originMessageId = extractMessageId(row.promptSource, row.sessionName);
        const targetActor = ClientInteractions.#parseTargetActor(row.targetActor);
        return this.#bindWaiter(
            row.interactionId,
            exact,
            row.recipient,
            {
                workspaceId: row.workspaceId,
                sessionId: row.sessionId,
                loopId: row.loopId,
                turnId: row.turnId,
            },
            signal,
            false,
            originMessageId,
            targetActor,
        );
    }

    async suspendQuestionsForShutdown(): Promise<void> {
        while (this.#registering.size > 0) {
            await Promise.allSettled([...this.#registering]);
        }
        for (const waiter of [...this.#pending.values()]) {
            if (waiter.request.toolName === "question") {
                waiter.suspend();
            }
        }
    }

    hasEphemeralPending(): boolean {
        for (const waiter of this.#pending.values()) {
            if (waiter.request.toolName !== "question") return true;
        }
        return false;
    }

    #bindWaiter(
        interactionId: number,
        exact: ClientInteractionRequest,
        recipient: string,
        ids: { workspaceId: number; sessionId: number; loopId: number; turnId: number },
        signal: AbortSignal | undefined,
        emitPendingNow: boolean,
        originMessageId: string | null = null,
        targetActor?: ExteriorActorProfile,
    ): Promise<ClientInteractionResolution> {
        const deferred = Promise.withResolvers<ClientInteractionResolution>();
        let settled = false;
        let notifiedPending = !emitPendingNow;
        const onAbort = (): void => {
            void waiter.settle({
                rejection: signal?.reason ?? new DOMException("Operation aborted", "AbortError"),
            });
        };
        const waiter: InteractionWaiter = {
            request: exact,
            suspend: (): void => {
                if (settled) return;
                settled = true;
                this.#pending.delete(interactionId);
                signal?.removeEventListener("abort", onAbort);
                deferred.reject(new GracefulGateSuspendError());
            },
            settle: async (settlement): Promise<unknown> => {
                if (settled) return pendingFailure(interactionId);
                settled = true;
                this.#pending.delete(interactionId);
                signal?.removeEventListener("abort", onAbort);
                try {
                    if (settlement.message !== undefined) {
                        const { body, source, envelope } = settlement.message;
                        const admitted = await this.#db.drain_enqueue_message.get<{ id: number }>({
                            loop_id: ids.loopId, body, source, open_paths: "[]", evidence: JSON.stringify({ envelope }), address: source,
                            opened_turn_id: null, opened_sequence: null,
                        });
                        if (admitted === undefined) throw new Error(`Interaction ${interactionId} accepted no message.`);
                    }
                    const deleted = await this.#db.client_interaction_delete.get<{ id: number }>({
                        interaction_id: interactionId,
                    });
                    if (deleted === undefined) {
                        throw new Error(`Pending client interaction ${interactionId} lost its durable row.`);
                    }
                } catch (cause) {
                    deferred.reject(cause);
                    return cause;
                }
                if (notifiedPending) {
                    const settledEvent: ClientInteractionSettledEvent = {
                        workspaceId: ids.workspaceId,
                        kind: "interaction",
                        sessionId: ids.sessionId,
                        loopId: ids.loopId,
                        interactionId,
                        action: settlement.resolution?.action ?? "cancel",
                    };
                    for (const listener of this.#settledListeners) {
                        try {
                            listener(settledEvent);
                        } catch (cause) {
                            console.error("client interaction settled observer failed:", cause);
                        }
                    }
                }
                if (settlement.rejection !== undefined) deferred.reject(settlement.rejection);
                else if (settlement.resolution !== undefined) deferred.resolve(settlement.resolution);
                else deferred.reject(new Error(`Client interaction ${interactionId} settled without an outcome.`));
                return null;
            },
        };
        this.#pending.set(interactionId, waiter);
        signal?.addEventListener("abort", onAbort, { once: true });

        if (emitPendingNow) {
            const event: ClientInteractionPendingEvent = {
                ...Validator.assertClientInteractionProjection({
                    interactionId,
                    sessionId: ids.sessionId,
                    loopId: ids.loopId,
                    turnId: ids.turnId,
                    recipient,
                    request: exact,
                    ...(originMessageId === null ? {} : { originMessageId }),
                    ...(targetActor === undefined ? {} : { targetActor }),
                }),
                workspaceId: ids.workspaceId,
            };
            notifiedPending = true;
            for (const listener of this.#listeners) {
                try {
                    listener(event);
                } catch (cause) {
                    console.error("client interaction pending observer failed:", cause);
                }
            }
        }
        if (signal?.aborted) onAbort();
        return deferred.promise;
    }

    async resolve(interactionId: number, resolution: ClientInteractionResolution, respondent: ApplicationOwnerIdentity, message?: Settlement["message"]): Promise<void> {
        const waiter = this.#pending.get(interactionId);
        if (waiter === undefined) throw pendingFailure(interactionId);
        const pending = await this.#db.client_interaction_recipient.get<{ recipient: string; workspaceId: number }>({ interaction_id: interactionId });
        if (pending === undefined) throw pendingFailure(interactionId);
        if (pending.workspaceId !== respondent.workspaceId || pending.recipient !== respondent.address) {
            throw new OperationFailureError(Results.failure("interaction:resolution", "recipient-mismatch", 403,
                "Only the interaction's recipient may answer it.", {}, { interactionId }));
        }
        const exact = structuredClone(Validator.assertClientInteractionResolution(resolution));
        if (exact.action === "accept") {
            if (waiter.request.mode === "form") {
                const validation = Validator.validateJsonSchemaInstance(waiter.request.requestedSchema, exact.content);
                if (!validation.valid) {
                    throw new OperationFailureError(Results.failure(
                        "interaction:resolution", "interaction-response-invalid", 400,
                        "Response does not satisfy the pending interaction's schema.", {},
                        { interactionId, issues: validation.errors, retryable: false },
                    ));
                }
            } else if (exact.content !== undefined) {
                throw new OperationFailureError(Results.failure(
                    "interaction:resolution", "interaction-response-invalid", 400,
                    "URL elicitation accepts no content.", {},
                    { interactionId, retryable: false },
                ));
            }
        }
        const failure = await waiter.settle({ resolution: exact, message });
        if (failure !== null) throw failure;
    }

    // {§methods} — a durable row is resumable only while its operation still waits.
    async list(workspaceId: number): Promise<ClientInteractionProjection[]> {
        const rows = await this.#db.client_interaction_list.all<InteractionRow>({ workspace_id: workspaceId });
        return rows
            .filter((row) => this.#pending.has(row.interactionId))
            .map((row) => ClientInteractions.#project(row));
    }

    static #project(row: InteractionRow): ClientInteractionProjection {
        let request: unknown;
        try {
            request = JSON.parse(row.request);
        } catch (cause) {
            throw new Error(`Pending client interaction ${row.interactionId} has invalid request JSON.`, { cause });
        }
        const originMessageId = extractMessageId(row.promptSource, row.sessionName);
        const targetActor = ClientInteractions.#parseTargetActor(row.targetActor);
        return Validator.assertClientInteractionProjection({
            interactionId: row.interactionId,
            sessionId: row.sessionId,
            loopId: row.loopId,
            turnId: row.turnId,
            recipient: row.recipient,
            request: Validator.assertClientInteractionRequest(request),
            ...(originMessageId === null ? {} : { originMessageId }),
            ...(targetActor === undefined ? {} : { targetActor }),
        });
    }
}
