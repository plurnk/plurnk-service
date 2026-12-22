// {§acp-daemon-client} {§acp-proposal-resolve} Runtime-neutral GateController handles for
// ACP v2 `session/request_permission` and `elicitation/create` / `elicitation/complete`.
import type {
    CreateElicitationRequest,
    CreateElicitationResponse,
    RequestPermissionRequest,
    RequestPermissionResponse,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Validator,
    isRecord,
    projectExteriorActorProfile,
    type ClientInteractionProjection,
    type ExteriorActorProfile,
    type ProposalProjection,
} from "@plurnk/plurnk-contracts";

export type PermissionGateSettledReason =
    | "selected"
    | "cancelled"
    | "remote_cancelled"
    | "disconnected";

export type ElicitationGateSettledReason =
    | "accept"
    | "decline"
    | "cancel"
    | "remote_cancelled"
    | "completed"
    | "disconnected";

export type ElicitationAcceptContent = Extract<CreateElicitationResponse, { readonly action: "accept" }>["content"];

const extractProposalProjection = (request: RequestPermissionRequest): ProposalProjection | null => {
    const meta = request._meta;
    if (!isRecord(meta) || !isRecord(meta.plurnk) || !isRecord(meta.plurnk.proposal)) {
        return null;
    }
    try {
        return Validator.assertProposalProjection(meta.plurnk.proposal);
    } catch {
        return null;
    }
};

const extractInteractionProjection = (request: CreateElicitationRequest): ClientInteractionProjection | null => {
    const meta = request._meta;
    if (!isRecord(meta) || !isRecord(meta.plurnk) || !isRecord(meta.plurnk.interaction)) {
        return null;
    }
    try {
        return Validator.assertClientInteractionProjection(meta.plurnk.interaction);
    } catch {
        return null;
    }
};

const extractPermissionGateId = (request: RequestPermissionRequest, proposal: ProposalProjection | null): string => {
    if (proposal !== null) {
        return `${request.sessionId}:${proposal.coordinate}`;
    }
    const { subject } = request;
    if (isRecord(subject)) {
        if ("toolCallId" in subject && typeof subject.toolCallId === "string" && subject.toolCallId.length > 0) {
            return `${request.sessionId}:${subject.toolCallId}`;
        }
        if (
            "toolCall" in subject
            && isRecord(subject.toolCall)
            && typeof subject.toolCall.toolCallId === "string"
            && subject.toolCall.toolCallId.length > 0
        ) {
            return `${request.sessionId}:${subject.toolCall.toolCallId}`;
        }
    }
    return `${request.sessionId}:permission:${Date.now()}`;
};

const extractElicitationGateId = (
    request: CreateElicitationRequest,
    interaction: ClientInteractionProjection | null,
): string => {
    if ("elicitationId" in request && typeof request.elicitationId === "string" && request.elicitationId.length > 0) {
        return request.elicitationId;
    }
    if (interaction !== null) {
        return String(interaction.interactionId);
    }
    if ("toolCallId" in request && typeof request.toolCallId === "string" && request.toolCallId.length > 0) {
        return request.toolCallId.startsWith("int:") ? request.toolCallId.slice(4) : request.toolCallId;
    }
    return `elicitation:${Date.now()}`;
};

export class PermissionGateController {
    readonly kind = "permission" as const;
    readonly id: string;
    readonly sessionId: string;
    readonly request: RequestPermissionRequest;
    readonly proposal: ProposalProjection | null;
    readonly originMessageId: string | undefined;
    readonly signal: AbortSignal;

    readonly #deferred: PromiseWithResolvers<RequestPermissionResponse>;
    readonly #cancelListeners = new Set<(reason: "remote_cancelled" | "disconnected") => void>();
    readonly #onSettled: () => void;
    #settled = false;
    #settledReason: PermissionGateSettledReason | null = null;

    constructor(
        request: RequestPermissionRequest,
        signal: AbortSignal,
        onSettled: () => void,
        isConnectionAborted?: () => boolean,
    ) {
        this.request = request;
        this.sessionId = request.sessionId;
        this.signal = signal;
        this.proposal = extractProposalProjection(request);
        this.originMessageId = this.proposal?.originMessageId;
        this.id = extractPermissionGateId(request, this.proposal);
        this.#onSettled = onSettled;
        this.#deferred = Promise.withResolvers<RequestPermissionResponse>();

        const resolveAbortReason = (): "remote_cancelled" | "disconnected" =>
            isConnectionAborted?.() === true ? "disconnected" : "remote_cancelled";

        if (signal.aborted) {
            this.#settleRemote(resolveAbortReason());
        } else {
            signal.addEventListener(
                "abort",
                () => {
                    this.#settleRemote(resolveAbortReason());
                },
                { once: true },
            );
        }
    }

    get settled(): boolean {
        return this.#settled;
    }

    get settledReason(): PermissionGateSettledReason | null {
        return this.#settledReason;
    }

    get responsePromise(): Promise<RequestPermissionResponse> {
        return this.#deferred.promise;
    }

    onCancelled(listener: (reason: "remote_cancelled" | "disconnected") => void): () => void {
        if (this.#settledReason === "remote_cancelled" || this.#settledReason === "disconnected") {
            listener(this.#settledReason);
            return () => {};
        }
        this.#cancelListeners.add(listener);
        return () => {
            this.#cancelListeners.delete(listener);
        };
    }

    select(optionId: string, options?: { readonly body?: string }): boolean {
        if (this.#settled) return false;
        this.#settled = true;
        this.#settledReason = "selected";
        this.#onSettled();
        this.#deferred.resolve({
            outcome: { outcome: "selected", optionId },
            ...(options?.body !== undefined ? { _meta: { plurnk: { body: options.body } } } : {}),
        });
        return true;
    }

    approveOnce(options?: { readonly body?: string }): boolean {
        return this.select("allow_once", options);
    }

    approveAlways(options?: { readonly body?: string }): boolean {
        return this.select("allow_always", options);
    }

    rejectOnce(): boolean {
        return this.select("reject_once");
    }

    rejectAlways(): boolean {
        return this.select("reject_always");
    }

    cancel(): boolean {
        if (this.#settled) return false;
        this.#settled = true;
        this.#settledReason = "cancelled";
        this.#onSettled();
        this.#deferred.resolve({ outcome: { outcome: "cancelled" } });
        return true;
    }

    abortOnDisconnect(): void {
        this.#settleRemote("disconnected");
    }

    #settleRemote(reason: "remote_cancelled" | "disconnected"): void {
        if (this.#settled) return;
        this.#settled = true;
        this.#settledReason = reason;
        this.#onSettled();
        this.#deferred.resolve({ outcome: { outcome: "cancelled" } });
        for (const listener of this.#cancelListeners) {
            listener(reason);
        }
        this.#cancelListeners.clear();
    }
}

export class ElicitationGateController {
    readonly kind = "elicitation" as const;
    readonly id: string;
    readonly sessionId: string | undefined;
    readonly request: CreateElicitationRequest;
    readonly interaction: ClientInteractionProjection | null;
    readonly originMessageId: string | undefined;
    readonly targetActor: ExteriorActorProfile | undefined;
    readonly signal: AbortSignal;

    readonly #deferred: PromiseWithResolvers<CreateElicitationResponse>;
    readonly #cancelListeners = new Set<(reason: "remote_cancelled" | "completed" | "disconnected") => void>();
    readonly #onSettled: () => void;
    #settled = false;
    #settledReason: ElicitationGateSettledReason | null = null;

    constructor(
        request: CreateElicitationRequest,
        signal: AbortSignal,
        onSettled: () => void,
        isConnectionAborted?: () => boolean,
    ) {
        this.request = request;
        this.interaction = extractInteractionProjection(request);
        this.id = extractElicitationGateId(request, this.interaction);
        this.sessionId = "sessionId" in request && typeof request.sessionId === "string" ? request.sessionId : undefined;
        this.signal = signal;
        this.originMessageId = this.interaction?.originMessageId;
        const rawMetaActor =
            isRecord(request._meta) && isRecord(request._meta.plurnk)
                ? projectExteriorActorProfile(request._meta.plurnk.actorProfile)
                : undefined;
        this.targetActor = this.interaction?.targetActor ?? rawMetaActor;
        this.#onSettled = onSettled;
        this.#deferred = Promise.withResolvers<CreateElicitationResponse>();

        const resolveAbortReason = (): "remote_cancelled" | "disconnected" =>
            isConnectionAborted?.() === true ? "disconnected" : "remote_cancelled";

        if (signal.aborted) {
            this.#settleRemote(resolveAbortReason());
        } else {
            signal.addEventListener(
                "abort",
                () => {
                    this.#settleRemote(resolveAbortReason());
                },
                { once: true },
            );
        }
    }

    get settled(): boolean {
        return this.#settled;
    }

    get settledReason(): ElicitationGateSettledReason | null {
        return this.#settledReason;
    }

    get responsePromise(): Promise<CreateElicitationResponse> {
        return this.#deferred.promise;
    }

    onCancelled(listener: (reason: "remote_cancelled" | "completed" | "disconnected") => void): () => void {
        if (
            this.#settledReason === "remote_cancelled"
            || this.#settledReason === "completed"
            || this.#settledReason === "disconnected"
        ) {
            listener(this.#settledReason);
            return () => {};
        }
        this.#cancelListeners.add(listener);
        return () => {
            this.#cancelListeners.delete(listener);
        };
    }

    accept(content?: ElicitationAcceptContent): boolean {
        if (this.#settled) return false;
        this.#settled = true;
        this.#settledReason = "accept";
        this.#onSettled();
        this.#deferred.resolve({
            action: "accept",
            ...(content !== undefined ? { content } : {}),
        });
        return true;
    }

    decline(): boolean {
        if (this.#settled) return false;
        this.#settled = true;
        this.#settledReason = "decline";
        this.#onSettled();
        this.#deferred.resolve({ action: "decline" });
        return true;
    }

    cancel(): boolean {
        if (this.#settled) return false;
        this.#settled = true;
        this.#settledReason = "cancel";
        this.#onSettled();
        this.#deferred.resolve({ action: "cancel" });
        return true;
    }

    completeExternally(): void {
        this.#settleRemote("completed");
    }

    abortOnDisconnect(): void {
        this.#settleRemote("disconnected");
    }

    #settleRemote(reason: "remote_cancelled" | "completed" | "disconnected"): void {
        if (this.#settled) return;
        this.#settled = true;
        this.#settledReason = reason;
        this.#onSettled();
        this.#deferred.resolve({ action: "cancel" });
        for (const listener of this.#cancelListeners) {
            listener(reason);
        }
        this.#cancelListeners.clear();
    }
}

export type PlurnkGateController = PermissionGateController | ElicitationGateController;
