// {§acp-proposal-resolve} {§acp-session-owner} {§acp-actor-isolation} Permission and elicitation gate translation and first-responder-wins peer arbitration.

import {
    methods,
    type CreateElicitationRequest,
    type ElicitationSchema,
    type RequestPermissionRequest,
    type SessionUpdate,
    type ToolCallContent,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    deriveWorkspaceSessionCapabilityScope,
    evaluatePrincipalCapabilities,
    isDefaultExteriorActor,
    isRecord,
    isSessionCapabilitySubset,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    parseExteriorActor,
    sanitizeActorHandle,
    type ClientInteractionProjection,
    type ClientInteractionResolution,
    type ExteriorActorProfile,
    type ProblemDetails,
    type ProposalProjection,
    type ProposalResolution,
    type WorkspaceScopeTarget,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import { buildDiffChanges, buildUnifiedDiff } from "./diff.ts";
import { extractStartLine } from "./log-entry-projection.ts";
import {
    resolveCurrentAcpOwnerAddress,
    workspaceScopeTarget,
    type AcpPeer,
    type BoundSession,
} from "./sessions.ts";
import SessionTranslator, { terminalIdForEntry } from "./SessionTranslator.ts";

interface Resolution extends ProposalResolution {
    readonly logEntryId: number;
}

interface InteractionResolution {
    readonly interactionId: number;
    readonly resolution: ClientInteractionResolution;
}

const interactionToolCallId = (interactionId: number): string => `int:${interactionId}`;

const STANDARD_PERMISSION_OPTIONS = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" as const },
    { optionId: "allow_always", name: "Allow always", kind: "allow_always" as const },
    { optionId: "reject_once", name: "Reject once", kind: "reject_once" as const },
    { optionId: "reject_always", name: "Reject always", kind: "reject_always" as const },
];

const ONCE_ONLY_PERMISSION_OPTIONS = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" as const },
    { optionId: "reject_once", name: "Reject once", kind: "reject_once" as const },
];

const peerResolvedByProfile = (seam: ApplicationPort, peer: AcpPeer): ExteriorActorProfile | undefined => {
    if (seam.credentials.face() === null) return undefined;
    const rawSubject = typeof peer.subject === "string" ? peer.subject.trim() : "";
    if (rawSubject.length === 0) return undefined;
    const parsed = parseExteriorActor(rawSubject, "acp");
    const fallbackId = rawSubject.replace(/^acp:\/\//u, "").trim();
    const id = parsed?.id ?? (fallbackId.length > 0 ? fallbackId : "");
    if (id.length === 0 || isDefaultExteriorActor(id)) return undefined;
    return {
        id,
        handle: peer.handle ?? parsed?.handle ?? sanitizeActorHandle(id) ?? "actor",
        ...(peer.name !== undefined ? { name: peer.name } : {}),
    };
};

const peerVerifiedActorId = (peer: AcpPeer): string | undefined => {
    const rawSubject = typeof peer.subject === "string" ? peer.subject.trim() : "";
    if (rawSubject.length === 0) return undefined;
    const parsed = parseExteriorActor(rawSubject, "acp");
    const fallbackId = rawSubject.replace(/^acp:\/\//u, "").trim();
    const id = parsed?.id ?? (fallbackId.length > 0 ? fallbackId : "");
    return id.length > 0 && !isDefaultExteriorActor(id) ? id : undefined;
};

const peerCanReceiveProposal = (
    seam: ApplicationPort,
    peer: AcpPeer,
    session: BoundSession,
    wsTarget: WorkspaceScopeTarget,
): boolean => {
    if (session.isolatedActorId !== undefined) return false;
    const evaluated = evaluatePrincipalCapabilities(peer.scopes, {
        scopesSupported: seam.credentials.face()?.scopesSupported,
    });
    if (!evaluated.ok) return false;
    if (isWorkspaceActorOnlyPrincipal(evaluated.capabilities, wsTarget)) return false;
    if (isWorkspaceFullAuthority(evaluated.capabilities, wsTarget)) return true;
    const derived = deriveWorkspaceSessionCapabilityScope(evaluated.capabilities, wsTarget);
    return derived.allowed && isSessionCapabilitySubset(session.capabilityScope, derived.scope);
};

const peerCanReceiveInteraction = (
    seam: ApplicationPort,
    peer: AcpPeer,
    session: BoundSession,
    wsTarget: WorkspaceScopeTarget,
    interaction: ClientInteractionProjection,
): boolean => {
    const targetActor = interaction.targetActor;
    if (targetActor === undefined) {
        return session.isolatedActorId === undefined;
    }
    if (session.isolatedActorId !== undefined) {
        return session.isolatedActorId === targetActor.id;
    }
    if ((seam.credentials.face() === null && peer.scopes === undefined) || peer.canDelegateActor === true) {
        return true;
    }
    const evaluated = evaluatePrincipalCapabilities(peer.scopes, {
        scopesSupported: seam.credentials.face()?.scopesSupported,
    });
    if (!evaluated.ok) return false;
    if (
        evaluated.capabilities.hasRecognizedCapability &&
        isWorkspaceFullAuthority(evaluated.capabilities, wsTarget)
    ) {
        return true;
    }
    return peerVerifiedActorId(peer) === targetActor.id;
};

const peerCanWriteStandingRules = (
    seam: ApplicationPort,
    peer: AcpPeer,
    wsTarget: WorkspaceScopeTarget,
): boolean => {
    const evaluated = evaluatePrincipalCapabilities(peer.scopes, {
        scopesSupported: seam.credentials.face()?.scopesSupported,
    });
    return evaluated.ok && isWorkspaceFullAuthority(evaluated.capabilities, wsTarget);
};

const proposalToolCall = (
    proposal: ProposalProjection,
): Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }> => {
    const attrs = isRecord(proposal.attrs) ? proposal.attrs : {};
    const target =
        proposal.target?.pathname ??
        proposal.target?.scheme ??
        (typeof attrs.path === "string" ? attrs.path : null);
    const subject = proposal.subject;
    const title = subject?.type === "tool_call"
        ? subject.title
        : target === null
            ? proposal.op
            : `${proposal.op} (${target})`;
    const kind = subject?.type === "tool_call"
        ? subject.kind
        : SessionTranslator.toolKindOf(proposal.op, proposal.target?.scheme ?? null);
    const startLine = extractStartLine(attrs);
    const locations = subject?.type === "tool_call" && subject.locations !== undefined
        ? subject.locations.map((loc, idx) =>
              idx === 0 && startLine !== undefined && !("line" in loc)
                  ? { ...loc, line: startLine }
                  : loc,
          )
        : target !== null
            ? [{ path: target, ...(startLine !== undefined ? { line: startLine } : {}) }]
            : undefined;
    const content: ToolCallContent[] = [];
    if (subject?.type === "tool_call" && subject.diff !== undefined) {
        content.push({
            type: "diff",
            changes: buildDiffChanges({
                op: proposal.op,
                path: subject.diff.path,
                attrs,
            }),
            patch: {
                format: "git_patch",
                text: subject.diff.patch,
            },
        });
    } else if (typeof attrs.patch === "string" && attrs.patch.length > 0) {
        const path = target ?? "";
        content.push({
            type: "diff",
            changes: buildDiffChanges({
                op: proposal.op,
                path,
                attrs,
            }),
            patch: {
                format: "git_patch",
                text: attrs.patch,
            },
        });
    } else if (typeof attrs.original === "string" && typeof attrs.patched === "string") {
        const path = target ?? "";
        content.push({
            type: "diff",
            changes: buildDiffChanges({
                op: proposal.op,
                path,
                attrs,
            }),
            patch: {
                format: "git_patch",
                text: buildUnifiedDiff(path, attrs.original, attrs.patched),
            },
        });
    } else {
        const bodyText = typeof proposal.body === "string"
            ? proposal.body
            : typeof attrs.body === "string"
                ? attrs.body
                : "";
        if (bodyText.length > 0) {
            content.push({
                type: "content",
                content: { type: "text", text: bodyText },
            });
        }
    }
    return {
        sessionUpdate: "tool_call_update",
        toolCallId: proposal.coordinate,
        name: proposal.op,
        title,
        kind,
        status: "pending",
        capabilities: { cancel: {} },
        ...(locations !== undefined ? { locations } : {}),
        ...(content.length > 0 ? { content } : {}),
        rawInput: {
            op: proposal.op,
            target: proposal.target ?? null,
            ...(proposal.body !== undefined && proposal.body !== null ? { body: proposal.body } : {}),
        },
        _meta: {
            plurnk: {
                id: proposal.logEntryId,
                coordinate: proposal.coordinate,
                op: proposal.op,
                origin: "model",
                status: 202,
                loopId: proposal.loopId,
                turnId: proposal.turnId,
                ...(proposal.attrs !== undefined ? { attrs: proposal.attrs } : {}),
                proposal,
            },
        },
    };
};

const proposalPermissionRequest = (
    sessionId: string,
    proposal: ProposalProjection,
    allowStandingRules = true,
): RequestPermissionRequest => {
    const attrs = isRecord(proposal.attrs) ? proposal.attrs : {};
    const target =
        proposal.target?.pathname ??
        proposal.target?.scheme ??
        (typeof attrs.path === "string" ? attrs.path : null);
    const title = target === null ? proposal.op : `${proposal.op} (${target})`;
    const options = allowStandingRules ? [...STANDARD_PERMISSION_OPTIONS] : [...ONCE_ONLY_PERMISSION_OPTIONS];

    if (proposal.subject?.type === "command") {
        return {
            sessionId,
            title,
            description: "Review the requested command.",
            subject: {
                type: "command",
                command: proposal.subject.command,
                cwd: proposal.subject.cwd,
                toolCallId: proposal.coordinate,
                terminalId: terminalIdForEntry(proposal.logEntryId),
            },
            options,
            _meta: {
                plurnk: {
                    proposal,
                },
            },
        };
    }

    const toolCall = proposalToolCall(proposal);
    const { sessionUpdate: _, ...toolCallFields } = toolCall;
    return {
        sessionId,
        title: toolCall.title ?? title,
        description: "Review the requested action.",
        subject: {
            type: "tool_call",
            toolCall: toolCallFields,
        },
        options,
        _meta: {
            plurnk: {
                proposal,
            },
        },
    };
};

const extractEditedBody = (response: Record<string, unknown>, outcome: Record<string, unknown>): string | undefined => {
    if (isRecord(response._meta) && isRecord(response._meta.plurnk) && typeof response._meta.plurnk.body === "string") {
        return response._meta.plurnk.body;
    }
    if (isRecord(outcome._meta) && isRecord(outcome._meta.plurnk) && typeof outcome._meta.plurnk.body === "string") {
        return outcome._meta.plurnk.body;
    }
    return undefined;
};

const resolutionFromPermissionResponse = (
    logEntryId: number,
    response: unknown,
    allowStandingRules = true,
): Resolution | null => {
    if (!Number.isSafeInteger(logEntryId) || logEntryId <= 0) return null;
    if (!isRecord(response) || !isRecord(response.outcome)) return null;

    const kind = response.outcome.outcome;
    if (kind === "cancelled") {
        return { logEntryId, decision: "cancel" };
    }
    if (kind === "selected") {
        const optionId = response.outcome.optionId;
        const body = extractEditedBody(response, response.outcome);
        if (optionId === "allow_once") {
            return { logEntryId, decision: "accept", scope: "once", ...(body !== undefined ? { body } : {}) };
        }
        if (optionId === "allow_always") {
            if (!allowStandingRules) return null;
            return { logEntryId, decision: "accept", scope: "always", outcome: "allow_always", ...(body !== undefined ? { body } : {}) };
        }
        if (optionId === "reject_once") {
            return { logEntryId, decision: "reject", scope: "once" };
        }
        if (optionId === "reject_always") {
            if (!allowStandingRules) return null;
            return { logEntryId, decision: "reject", scope: "always", outcome: "reject_always" };
        }
    }
    return null;
};

const interactionMetaPlurnk = (interaction: ClientInteractionProjection): Record<string, unknown> => ({
    interaction,
    ...(interaction.targetActor !== undefined
        ? {
              actor: interaction.targetActor.handle,
              actorProfile: interaction.targetActor,
          }
        : {}),
});

const interactionToolCall = (interaction: ClientInteractionProjection): SessionUpdate => ({
    sessionUpdate: "tool_call_update",
    toolCallId: interactionToolCallId(interaction.interactionId),
    name: interaction.request.toolName,
    title: interaction.request.toolName,
    kind: "other",
    status: "in_progress",
    capabilities: { cancel: {} },
    rawInput: interaction.request,
    _meta: {
        plurnk: interactionMetaPlurnk(interaction),
    },
});

const interactionToolCallResult = (
    interactionId: number,
    resolution: ClientInteractionResolution,
    interaction?: ClientInteractionProjection,
): SessionUpdate => ({
    sessionUpdate: "tool_call_update",
    toolCallId: interactionToolCallId(interactionId),
    status: resolution.action === "accept" ? "completed" : "failed",
    capabilities: { cancel: null },
    rawOutput: resolution,
    content: [{ type: "content", content: { type: "text", text: JSON.stringify(resolution) } }],
    ...(interaction !== undefined
        ? {
              _meta: {
                  plurnk: interactionMetaPlurnk(interaction),
              },
          }
        : {}),
});

const interactionElicitationRequest = (
    sessionId: string,
    interaction: ClientInteractionProjection,
): CreateElicitationRequest => {
    const { request } = interaction;
    const plurnkMeta = interactionMetaPlurnk(interaction);
    if (request.mode === "url") {
        return {
            scope: "session",
            sessionId,
            toolCallId: interactionToolCallId(interaction.interactionId),
            mode: "url",
            message: request.message,
            elicitationId: request.elicitationId,
            url: request.url,
            _meta: {
                plurnk: plurnkMeta,
            },
        };
    }
    const rawSchema = request.requestedSchema;
    const schema = rawSchema.type === "object"
        ? { properties: {}, ...rawSchema }
        : {
            type: "object",
            properties: {
                value: rawSchema,
            },
        };
    return {
        scope: "session",
        sessionId,
        toolCallId: interactionToolCallId(interaction.interactionId),
        mode: "form",
        message: request.message,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- form schema normalized to object root above
        requestedSchema: schema as unknown as ElicitationSchema,
        _meta: {
            plurnk: plurnkMeta,
        },
    };
};

const interactionResolutionFromResponse = (
    interactionId: number,
    response: unknown,
): InteractionResolution | null => {
    if (!Number.isSafeInteger(interactionId) || interactionId <= 0) return null;
    if (!isRecord(response)) return null;

    if (response.action === "cancel" || response.action === "decline") {
        return { interactionId, resolution: { action: response.action } };
    }
    if (response.action === "accept") {
        return {
            interactionId,
            resolution: {
                action: "accept",
                ...(isRecord(response.content) ? { content: response.content } : {}),
            },
        };
    }
    return null;
};

export interface ActiveGate {
    readonly key: string;
    readonly workspaceId: number;
    readonly sessionId: number;
    readonly kind: "proposal" | "interaction";
    readonly proposal?: ProposalProjection;
    readonly interaction?: ClientInteractionProjection;
    readonly peerControllers: Map<AcpPeer, AbortController>;
    settling: boolean;
    settled: boolean;
}

export class GateTracker {
    readonly #activeGates = new Map<string, ActiveGate>();

    openOrGet(
        workspaceId: number,
        sessionId: number,
        kind: "proposal" | "interaction",
        proposal?: ProposalProjection,
        interaction?: ClientInteractionProjection,
    ): ActiveGate {
        const id = kind === "proposal" ? proposal!.logEntryId : interaction!.interactionId;
        const key = `${workspaceId}:${kind}:${id}`;
        let gate = this.#activeGates.get(key);
        if (gate === undefined || gate.settled) {
            gate = {
                key,
                workspaceId,
                sessionId,
                kind,
                proposal,
                interaction,
                peerControllers: new Map(),
                settling: false,
                settled: false,
            };
            this.#activeGates.set(key, gate);
        }
        return gate;
    }

    cancelProposalIfSettled(workspaceId: number, entryId: number, state: string): void {
        if (state === "proposed") return;
        const gateKey = `${workspaceId}:proposal:${entryId}`;
        const existingGate = this.#activeGates.get(gateKey);
        if (existingGate !== undefined) {
            existingGate.settled = true;
            this.#activeGates.delete(gateKey);
            for (const ctrl of existingGate.peerControllers.values()) ctrl.abort();
            existingGate.peerControllers.clear();
        }
    }

    settleInteractionIfPending(
        workspaceId: number,
        interactionId: number,
        action: "accept" | "decline" | "cancel",
        peers: ReadonlySet<AcpPeer>,
        broadcastSessionUpdate: (
            workspaceId: number,
            sessionId: number,
            buildUpdates: (session: BoundSession) => readonly { readonly sessionId: string; readonly update: SessionUpdate }[],
        ) => void,
    ): void {
        const gateKey = `${workspaceId}:interaction:${interactionId}`;
        const existingGate = this.#activeGates.get(gateKey);
        if (existingGate === undefined || existingGate.settled || existingGate.settling) {
            return;
        }
        const dispatchedPeers = [...existingGate.peerControllers.keys()];
        existingGate.settled = true;
        this.#activeGates.delete(gateKey);
        for (const ctrl of existingGate.peerControllers.values()) {
            ctrl.abort();
        }
        existingGate.peerControllers.clear();

        const hasOtherSessionGate = [...this.#activeGates.values()].some(
            (g) =>
                !g.settled &&
                !g.settling &&
                g.workspaceId === workspaceId &&
                g.sessionId === existingGate.sessionId,
        );
        if (!hasOtherSessionGate) {
            broadcastSessionUpdate(workspaceId, existingGate.sessionId, (s) => [
                {
                    sessionId: s.acpSessionId,
                    update: {
                        sessionUpdate: "state_update",
                        state: "running",
                    },
                },
            ]);
        }

        const elicitationId =
            existingGate.interaction?.request.mode === "url"
                ? existingGate.interaction.request.elicitationId
                : String(interactionId);
        const notifyPeers = dispatchedPeers.length > 0 ? dispatchedPeers : [...peers];
        for (const p of notifyPeers) {
            if (!peers.has(p) || p.client === null) continue;
            if (existingGate.interaction !== undefined) {
                const matchingBound = [...p.sessions.values()].find(
                    (s) => s.workspaceId === workspaceId && s.sessionId === existingGate.sessionId,
                );
                if (
                    matchingBound !== undefined &&
                    matchingBound.isolatedActorId !== undefined &&
                    matchingBound.isolatedActorId !== existingGate.interaction.targetActor?.id
                ) {
                    continue;
                }
            }
            void p.client
                .notify(methods.client.elicitation.complete, { elicitationId })
                .catch(() => undefined);
        }

        const resolution: ClientInteractionResolution = { action };
        broadcastSessionUpdate(workspaceId, existingGate.sessionId, (s) => [
            {
                sessionId: s.acpSessionId,
                update: interactionToolCallResult(interactionId, resolution, existingGate.interaction),
            },
        ]);
    }

    cancelSessionGates(workspaceId: number, sessionId: number): void {
        for (const [key, gate] of this.#activeGates.entries()) {
            if (gate.workspaceId === workspaceId && gate.sessionId === sessionId) {
                gate.settled = true;
                this.#activeGates.delete(key);
                for (const ctrl of gate.peerControllers.values()) ctrl.abort();
                gate.peerControllers.clear();
            }
        }
    }

    removePeer(peer: AcpPeer): void {
        for (const gate of this.#activeGates.values()) {
            const ctrl = gate.peerControllers.get(peer);
            if (ctrl !== undefined) {
                ctrl.abort();
                gate.peerControllers.delete(peer);
            }
        }
    }

    removePeerSession(peer: AcpPeer, workspaceId: number, sessionIds: ReadonlySet<number>): void {
        for (const gate of this.#activeGates.values()) {
            if (gate.workspaceId === workspaceId && sessionIds.has(gate.sessionId)) {
                const ctrl = gate.peerControllers.get(peer);
                if (ctrl !== undefined) {
                    ctrl.abort();
                    gate.peerControllers.delete(peer);
                }
            }
        }
    }

    clear(): void {
        for (const gate of this.#activeGates.values()) {
            gate.settled = true;
            for (const ctrl of gate.peerControllers.values()) ctrl.abort();
            gate.peerControllers.clear();
        }
        this.#activeGates.clear();
    }

    activeForWorkspace(workspaceId: number): readonly ActiveGate[] {
        const result: ActiveGate[] = [];
        for (const gate of this.#activeGates.values()) {
            if (!gate.settled && gate.workspaceId === workspaceId) {
                result.push(gate);
            }
        }
        return result;
    }

    dispatchToPeer(
        gate: ActiveGate,
        peer: AcpPeer,
        session: BoundSession,
        seam: ApplicationPort,
        peers: ReadonlySet<AcpPeer>,
        notifyPeerSession: (peer: AcpPeer, sessionId: string, update: SessionUpdate) => void,
        broadcastSessionUpdate: (
            workspaceId: number,
            sessionId: number,
            buildUpdates: (session: BoundSession) => readonly { readonly sessionId: string; readonly update: SessionUpdate }[],
        ) => void,
    ): void {
        if (peer.client === null || gate.settled) return;
        if (session.heldUpdates !== undefined) return;
        if (gate.peerControllers.has(peer)) return;

        const wsTarget = workspaceScopeTarget(gate.workspaceId, session.workspaceName);
        if (gate.kind === "proposal" && gate.proposal !== undefined) {
            if (!peerCanReceiveProposal(seam, peer, session, wsTarget)) {
                return;
            }
        } else if (gate.kind === "interaction" && gate.interaction !== undefined) {
            if (!peerCanReceiveInteraction(seam, peer, session, wsTarget, gate.interaction)) {
                return;
            }
        }

        const controller = new AbortController();
        gate.peerControllers.set(peer, controller);

        if (gate.kind === "proposal" && gate.proposal !== undefined) {
            const proposal = gate.proposal;
            const allowStandingRules = peerCanWriteStandingRules(seam, peer, wsTarget);
            if (proposal.sessionId === session.sessionId) {
                notifyPeerSession(peer, session.acpSessionId, proposalToolCall(proposal));
            }
            const req = proposalPermissionRequest(session.acpSessionId, proposal, allowStandingRules);
            void peer.client
                .request(methods.client.session.requestPermission, req, {
                    cancellationSignal: controller.signal,
                    stopWaitingOnCancel: true,
                })
                .then(async (response) => {
                    if (gate.settled || controller.signal.aborted) return;
                    if (!peerCanReceiveProposal(seam, peer, session, wsTarget)) return;
                    const resolution = resolutionFromPermissionResponse(
                        proposal.logEntryId,
                        response,
                        allowStandingRules,
                    );
                    if (resolution === null) return;
                    const resolvedBy = peerResolvedByProfile(seam, peer);
                    await this.#settle(
                        gate,
                        peer,
                        session,
                        async () => {
                            const ownerAddress = await resolveCurrentAcpOwnerAddress(
                                seam,
                                gate.workspaceId,
                                proposal.sessionId,
                                proposal.owner,
                            );
                            await seam.resolveProposal(
                                resolution.logEntryId,
                                {
                                    decision: resolution.decision,
                                    ...(resolution.scope !== undefined ? { scope: resolution.scope } : {}),
                                    ...(resolution.outcome !== undefined ? { outcome: resolution.outcome } : {}),
                                    ...(resolution.body !== undefined ? { body: resolution.body } : {}),
                                    ...(resolvedBy !== undefined ? { resolvedBy } : {}),
                                },
                                { workspaceId: gate.workspaceId, address: ownerAddress },
                            );
                        },
                        notifyPeerSession,
                        broadcastSessionUpdate,
                    );
                })
                .catch(() => {
                    gate.peerControllers.delete(peer);
                });
        } else if (gate.kind === "interaction" && gate.interaction !== undefined) {
            const interaction = gate.interaction;
            notifyPeerSession(peer, session.acpSessionId, interactionToolCall(interaction));
            const req = interactionElicitationRequest(session.acpSessionId, interaction);
            void peer.client
                .request(methods.client.elicitation.create, req, {
                    cancellationSignal: controller.signal,
                    stopWaitingOnCancel: true,
                })
                .then(async (response) => {
                    if (gate.settled || controller.signal.aborted) return;
                    if (!peerCanReceiveInteraction(seam, peer, session, wsTarget, interaction)) return;
                    const resolved = interactionResolutionFromResponse(interaction.interactionId, response);
                    if (resolved === null) return;
                    const dispatchedPeers = [...gate.peerControllers.keys()];
                    await this.#settle(
                        gate,
                        peer,
                        session,
                        async () => {
                            const ownerAddress = await resolveCurrentAcpOwnerAddress(
                                seam,
                                gate.workspaceId,
                                interaction.sessionId,
                                interaction.recipient,
                            );
                            await seam.resolveClientInteraction(
                                resolved.interactionId,
                                resolved.resolution,
                                { workspaceId: gate.workspaceId, address: ownerAddress },
                            );
                            const notifyPeers = dispatchedPeers.length > 0 ? dispatchedPeers : [...peers];
                            for (const p of notifyPeers) {
                                if (!peers.has(p) || p.client === null) continue;
                                const matchingBound = [...p.sessions.values()].find(
                                    (s) => s.workspaceId === gate.workspaceId && s.sessionId === gate.sessionId,
                                );
                                if (
                                    matchingBound !== undefined &&
                                    matchingBound.isolatedActorId !== undefined &&
                                    matchingBound.isolatedActorId !== interaction.targetActor?.id
                                ) {
                                    continue;
                                }
                                void p.client
                                    .notify(methods.client.elicitation.complete, {
                                        elicitationId:
                                            interaction.request.mode === "url"
                                                ? interaction.request.elicitationId
                                                : String(interaction.interactionId),
                                    })
                                    .catch(() => undefined);
                            }
                            broadcastSessionUpdate(gate.workspaceId, gate.sessionId, (s) => [
                                {
                                    sessionId: s.acpSessionId,
                                    update: interactionToolCallResult(resolved.interactionId, resolved.resolution, interaction),
                                },
                            ]);
                        },
                        notifyPeerSession,
                        broadcastSessionUpdate,
                    );
                })
                .catch(() => {
                    gate.peerControllers.delete(peer);
                });
        }
    }

    async #settle(
        gate: ActiveGate,
        winner: AcpPeer,
        session: BoundSession,
        resolveInCore: () => Promise<void>,
        notifyPeerSession: (peer: AcpPeer, sessionId: string, update: SessionUpdate) => void,
        broadcastSessionUpdate: (
            workspaceId: number,
            sessionId: number,
            buildUpdates: (session: BoundSession) => readonly { readonly sessionId: string; readonly update: SessionUpdate }[],
        ) => void,
    ): Promise<void> {
        if (gate.settled || gate.settling) return;
        gate.settling = true;
        const hasOtherSessionGate = [...this.#activeGates.values()].some(
            (g) => g !== gate && !g.settled && !g.settling && g.workspaceId === gate.workspaceId && g.sessionId === gate.sessionId,
        );
        if (!hasOtherSessionGate) {
            broadcastSessionUpdate(gate.workspaceId, gate.sessionId, (s) => [
                {
                    sessionId: s.acpSessionId,
                    update: {
                        sessionUpdate: "state_update",
                        state: "running",
                    },
                },
            ]);
        }
        try {
            await resolveInCore();
        } catch (err) {
            gate.settling = false;
            gate.peerControllers.delete(winner);
            const problem =
                Problems.fromError(err) ??
                (isRecord(err) && isRecord(err.problem)
                    ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- guarded as record and read defensively below
                      (err.problem as unknown as ProblemDetails)
                    : null);
            const isAlreadySettled =
                problem !== null &&
                (problem.status === 409 ||
                    (typeof problem.code === "string" && problem.code.endsWith("not-pending")) ||
                    (typeof problem.type === "string" && problem.type.endsWith("not-pending")));
            if (isAlreadySettled) {
                gate.settled = true;
                this.#activeGates.delete(gate.key);
                for (const ctrl of gate.peerControllers.values()) {
                    ctrl.abort();
                }
                gate.peerControllers.clear();
                return;
            }
            if (!hasOtherSessionGate) {
                broadcastSessionUpdate(gate.workspaceId, gate.sessionId, (s) => [
                    {
                        sessionId: s.acpSessionId,
                        update: {
                            sessionUpdate: "state_update",
                            state: "requires_action",
                        },
                    },
                ]);
            }
            if (problem !== null) {
                notifyPeerSession(winner, session.acpSessionId, {
                    sessionUpdate: "notice",
                    severity: "error",
                    title: problem.title,
                    description: problem.detail,
                    _meta: {
                        plurnk: {
                            problem,
                        },
                    },
                });
            }
            return;
        }
        gate.settling = false;
        gate.settled = true;
        this.#activeGates.delete(gate.key);

        for (const [peer, ctrl] of gate.peerControllers.entries()) {
            if (peer !== winner) {
                ctrl.abort();
            }
        }
        gate.peerControllers.clear();
    }
}
