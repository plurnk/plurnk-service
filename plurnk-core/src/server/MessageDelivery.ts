// A message's delivery to a session: the seam's runLoop and the session scheme's injectSession both resolve the session's
// model and effort, read the card, prepare the message with its attachments, attribute its source, and inject it into
// the session's drain, which starts a loop or folds into the active one. Split out of Daemon, which keeps the drain's
// run callback and the delegating port entry point.
import {
    formatExteriorActorInput,
    isDefaultExteriorActor,
    parseExteriorActor,
    type ApplicationPersonaProjection,
    type Effort,
    type ExteriorActorInput,
    type ExteriorActorProfile,
    type JsonSchema,
    type MessageEvidence,
    type MessageResource,
    type ProposalPolicy,
    type TraceContextCarrier,
} from "@plurnk/plurnk-contracts";
import { Knob, activeTraceContext } from "@plurnk/plurnk-meta";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import type { ProviderSpec } from "@plurnk/plurnk-providers";
import { contentWeight } from "../sql/content-weight.ts";
import ContentUse from "../sql/ContentUse.ts";
import type { Db } from "../sql/Db.ts";
import type Engine from "../loop/Engine.ts";
import MessageResources from "../schemes/MessageResources.ts";
import Results, { OperationFailureError, type SchemeResult } from "../sql/results.ts";
import SessionControlAddress from "../session/SessionControlAddress.ts";
import { readInstructionsSystem } from "../teaching/teaching-corpus.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import ClientInput from "./client-input.ts";
import type { DrainInjectionArgs, DrainInjectionResult, TurnCeilingSelection } from "./DrainSupervisor.ts";
import { routeForSpec } from "./model-route.ts";
import type SessionModels from "./SessionModels.ts";

type EngineCallbacks = ConstructorParameters<typeof Engine>[0];
type InjectSession = NonNullable<EngineCallbacks["injectSession"]>;
type InjectSessionArgs = Parameters<InjectSession>[0];
type InjectSessionResult = Awaited<ReturnType<InjectSession>>;

export default class MessageDelivery {
    readonly #db: Db;
    readonly #sessionModels: SessionModels;
    readonly #mimetypes: Mimetypes;
    // The drain's unified inject: active sister → fold; idle → enqueue + drain ({§machine-processes}).
    readonly #inject: (args: DrainInjectionArgs) => Promise<DrainInjectionResult>;
    readonly #sessionCreated: ((workspaceId: number, sessionId: number) => Promise<void>) | undefined;
    readonly #assertStorageWrite: ((args: { readonly workspaceId: number; readonly operation: string }) => Promise<void>) | undefined;
    readonly #resolvePersona: ((workspaceId: number, personaName: string) => Promise<ApplicationPersonaProjection | null>) | undefined;
    readonly #onSessionInjected: ((args: {
        readonly workspaceId: number;
        readonly sourceSessionId: number;
        readonly sourceLoopId: number;
        readonly targetSessionId: number;
        readonly explicitActor?: ExteriorActorProfile;
    }) => Promise<void>) | undefined;

    constructor({ db, sessionModels, mimetypes, inject, sessionCreated, assertStorageWrite, resolvePersona, onSessionInjected }: {
        db: Db;
        sessionModels: SessionModels;
        mimetypes: Mimetypes;
        inject: (args: DrainInjectionArgs) => Promise<DrainInjectionResult>;
        sessionCreated?: (workspaceId: number, sessionId: number) => Promise<void>;
        assertStorageWrite?: (args: { readonly workspaceId: number; readonly operation: string }) => Promise<void>;
        resolvePersona?: (workspaceId: number, personaName: string) => Promise<ApplicationPersonaProjection | null>;
        onSessionInjected?: (args: {
            readonly workspaceId: number;
            readonly sourceSessionId: number;
            readonly sourceLoopId: number;
            readonly targetSessionId: number;
            readonly explicitActor?: ExteriorActorProfile;
        }) => Promise<void>;
    }) {
        this.#db = db;
        this.#sessionModels = sessionModels;
        this.#mimetypes = mimetypes;
        this.#inject = inject;
        this.#sessionCreated = sessionCreated;
        this.#assertStorageWrite = assertStorageWrite;
        this.#resolvePersona = resolvePersona;
        this.#onSessionInjected = onSessionInjected;
    }

    // {§methods} — drive/steer a loop. The module supplies only workspace/session/prompt;
    // the provider and the law-file system prompt are core's and stay inside. Returns immediately — the
    // loop runs async and its outcome arrives on the event source (xyz.plurnk.loop.terminated). `cancelDrain` (public)
    // is the cancel hook. Both funnel through the unified `inject`, which owns the drain lifecycle.
    async runLoop(args: { workspaceId: number; sessionId: number; loopId?: number; prompt: string; kind?: "message" | "event"; source?: string; messageAddress?: string; actor?: ExteriorActorProfile; attachments?: readonly MessageResource[]; envelope?: Readonly<Record<string, unknown>>; maxTurns?: number; openPaths?: string[]; selector?: string; childSelector?: string | null; proposalPolicy?: ProposalPolicy | null; reply?: boolean; wake?: boolean; outputSchema?: JsonSchema; traceContext?: TraceContextCarrier }): Promise<SchemeResult & { action: "injected_next_turn" | "enqueued_new_loop" | "published_passive"; loopId: number; turnSeq?: number }> {
        const workspaceId = ClientInput.assertId("runLoop", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("runLoop", "sessionId", args.sessionId);
        const recipientLoopId = args.loopId === undefined ? undefined : ClientInput.assertId("runLoop", "loopId", args.loopId);
        await this.#sessionModels.assertModelSession(workspaceId, sessionId);
        const attachments = ClientInput.assertMessageResources("runLoop", args.attachments);
        if (attachments.length > 0 && this.#assertStorageWrite !== undefined) {
            await this.#assertStorageWrite({ workspaceId, operation: "message.attachments" });
        }
        const body = ClientInput.assertPrompt("runLoop", args.prompt, attachments.length > 0);
        const deliveryKind = ClientInput.assertOptionalDeliveryKind("runLoop", args.kind);
        const source = ClientInput.assertOptionalSource("runLoop", args.source);
        const messageAddress = ClientInput.assertOptionalSource("runLoop", args.messageAddress);
        const actor = ClientInput.assertOptionalActorProfile("runLoop", args.actor);
        const requestedMaxTurns = ClientInput.assertMaxTurns("runLoop", args.maxTurns);
        const openPaths = ClientInput.assertOpenPaths("runLoop", args.openPaths);
        const selector = ClientInput.assertOptionalSelector("runLoop", "selector", args.selector);
        const childSelector = ClientInput.assertOptionalChildSelector("runLoop", args.childSelector);
        const proposalPolicy = ClientInput.assertOptionalProposalPolicy("runLoop", args.proposalPolicy);
        const deliveryFlags = ClientInput.assertDeliveryFlags("runLoop", args.reply, args.wake);
        const explicitOutputSchema = ClientInput.assertOptionalOutputSchema("runLoop", args.outputSchema, deliveryFlags.reply);
        const outputSchema = await this.#resolveEffectiveOutputSchema(
            workspaceId,
            sessionId,
            deliveryFlags.reply,
            explicitOutputSchema,
        );
        const traceContext = ClientInput.assertOptionalTraceContext(args.traceContext) ?? activeTraceContext();
        const hasPolicyMutation = selector !== undefined || childSelector !== undefined;
        if (deliveryFlags.wake || selector !== undefined) {
            await this.#sessionModels.assertRunLoopConfigured(workspaceId, sessionId, selector);
        }
        const systemPrompt = await readInstructionsSystem(); // {§packet-inject}
        // {§operator-config-workspace-settings} — the enclosing ceiling (host -> service -> workspace) clamps
        // a per-call maxTurns; a seam caller must not bypass operator policy.
        const wsEnv = await WorkspaceConfig.resolve(this.#db, workspaceId);
        const ceiling = Knob.integer("PLURNK_SERVICE_MAX_TURNS", -1, wsEnv);
        const requested = requestedMaxTurns ?? ceiling;
        const maxTurns = ceiling < 0 ? requested : (requested < 0 ? ceiling : Math.min(requested, ceiling));
        const turnCeiling: TurnCeilingSelection = {
            effective: maxTurns,
            source: requestedMaxTurns === undefined ? "implicit" : "explicit" };
        const { action, loopId, messageId, turnSeq } = await ContentUse.read(this.#db, async () => {
            const delivered = await this.#prepareMessage(workspaceId, sessionId, body, attachments, args.envelope, actor, deliveryFlags, outputSchema, traceContext, deliveryKind);
            return this.#inject({
                workspaceId,
                sessionId,
                prompt: delivered.body,
                ...(recipientLoopId === undefined ? {} : { loopId: recipientLoopId }),
                evidence: delivered.evidence,
                ...(messageAddress === undefined ? {} : { messageAddress }),
                ...(source === undefined ? {} : { source }),
                ...(openPaths !== undefined ? { openPaths } : {}),
                ...(proposalPolicy === undefined ? {} : { proposalPolicy }),
                turnCeiling,
                reply: deliveryFlags.reply,
                wake: deliveryFlags.wake,
                ...(deliveryFlags.wake || hasPolicyMutation
                    ? {
                        resolvePolicy: ({ activeLoopId }) => this.#sessionModels.applyRunLoopPolicy({
                            workspaceId,
                            sessionId,
                            selector,
                            childSelector,
                            activeLoopId,
                        }),
                    }
                    : {}),
                systemPrompt });
        });
        const message = await this.#db.drain_message_path.get<{ path: string; key_path: string }>({ id: messageId });
        return {
            status: action === "published_passive" ? 200 : 100,
            action,
            loopId,
            ...(message !== undefined ? { resource: message.key_path } : {}),
            ...(turnSeq !== undefined ? { turnSeq } : {}),
        };
    }

    // {§session-model-selection} Preflight WORK/FORK model and effort overrides before creating the child session.
    async preflightSpawn(args: {
        readonly workspaceId: number;
        readonly sourceLoopId: number;
        readonly spawn: boolean;
        readonly override: NonNullable<InjectSessionArgs["spawnOverride"]>;
    }): Promise<void> {
        await this.#sessionModels.resolveSpawnGenerationPolicy({
            workspaceId: args.workspaceId,
            sourceLoopId: args.sourceLoopId,
            spawn: args.spawn,
            override: args.override,
        });
    }

    // session:// loop-start primitive — spawn/fork/irc deliver through the drain's inject (active sister → fold; idle →
    // enqueue + drain). The daemon owns provider + the law-file system prompt; the session scheme handler carries
    // neither. Fire-and-forget: the returned drain runs independently (the sister is its own session).
    // {§machine-processes}
    async injectSession({ workspaceId, sessionId, sourceLoopId, prompt, spawn, created, spawnOverride, attachments, opener, actor, reply, wake, outputSchema: rawOutputSchema }: InjectSessionArgs): Promise<InjectSessionResult> {
        await this.#sessionModels.assertModelSession(workspaceId, sessionId);
        if (attachments !== undefined && attachments.length > 0 && this.#assertStorageWrite !== undefined) {
            await this.#assertStorageWrite({ workspaceId, operation: "message.attachments" });
        }
        const deliveryFlags = ClientInput.assertDeliveryFlags("injectSession", reply, wake);
        const explicitOutputSchema = ClientInput.assertOptionalOutputSchema("injectSession", rawOutputSchema, deliveryFlags.reply);
        const outputSchema = await this.#resolveEffectiveOutputSchema(
            workspaceId,
            sessionId,
            deliveryFlags.reply,
            explicitOutputSchema,
        );
        const sender = await this.#db.drain_message_source.get<{ session_id: number; workspace_id: number }>({ loop_id: sourceLoopId });
        if (sender === undefined || sender.workspace_id !== workspaceId) {
            throw new Error(`injectSession: source loop ${sourceLoopId} does not belong to workspace ${workspaceId}`);
        }
        const { source, actor: resolvedActor } = await this.#messageSource(workspaceId, sourceLoopId, sender.session_id, sessionId, actor);
        await this.#onSessionInjected?.({
            workspaceId,
            sourceSessionId: sender.session_id,
            sourceLoopId,
            targetSessionId: sessionId,
            ...(resolvedActor !== undefined ? { explicitActor: resolvedActor } : {}),
        });
        const systemPrompt = await readInstructionsSystem(); // {§packet-inject}
        let providerSpec: ProviderSpec | undefined;
        let childProviderSpec: ProviderSpec | null = null;
        let effort: Effort | undefined;
        if (spawn !== true && spawnOverride === undefined) {
            // {§session-model-selection} — the voice door addresses an
            // existing session. Its own durable generation policy is the
            // receiver's identity; the daemon default and sender do not
            // overwrite it merely because a new loop must be minted.
            const targetPolicy = await this.#sessionModels.resolveSessionModel(sessionId, undefined, undefined, workspaceId);
            if (targetPolicy === null) {
                if (deliveryFlags.wake) {
                    throw new Error(`injectSession: session ${sessionId} has no resolvable model route`);
                }
            } else {
                providerSpec = targetPolicy.providerSpec;
                effort = targetPolicy.effort;
                childProviderSpec = await this.#sessionModels.resolveSessionChildModel(sessionId, undefined, workspaceId);
            }
        } else {
            const resolved = await this.#sessionModels.resolveSpawnGenerationPolicy({
                workspaceId,
                sourceLoopId,
                spawn: spawn === true,
                override: spawnOverride,
            });
            providerSpec = resolved.providerSpec;
            effort = resolved.effort;
            // {§session-model-selection} — lineage inheritance by value:
            // the child begins with the spawning loop's effective child
            // model and no separate override of its own.
            childProviderSpec = null;
            await this.#sessionModels.persistGenerationPolicy(sessionId, {
                model_route_id: await routeForSpec(this.#db, resolved.providerSpec),
                child_model_route_id: null,
                effort,
                effort_source: resolved.effortSource }, { spawn: true });
        }
        if (created === true) {
            await this.#sessionCreated?.(workspaceId, sessionId);
        }
        const inheritedTraceContext = activeTraceContext();
        const { action, loopId, messageId } = await ContentUse.read(this.#db, async () => {
            const delivered = await this.#prepareMessage(workspaceId, sessionId, prompt, attachments, undefined, resolvedActor, deliveryFlags, outputSchema, inheritedTraceContext);
            return this.#inject({
                workspaceId,
                sessionId,
                prompt: delivered.body,
                evidence: delivered.evidence,
                sourceLoopId,
                ...(source === undefined ? {} : { source }),
                ...(opener === undefined ? {} : { opener }),
                reply: deliveryFlags.reply,
                wake: deliveryFlags.wake,
                ...(providerSpec === undefined ? {} : { providerSpec }),
                ...(effort === undefined ? {} : { effort }),
                childProviderSpec,
                systemPrompt });
        });
        // {§loop-completion} — the message's durable address, as Open Work names it.
        const message = await this.#db.drain_message_path.get<{ path: string }>({ id: messageId });
        if (message === undefined) throw new Error(`injectSession: message ${messageId} has no address`);
        return { action, loopId, message: message.path };
    }

    async #resolveEffectiveOutputSchema(
        workspaceId: number,
        sessionId: number,
        reply: boolean,
        explicitOutputSchema: JsonSchema | undefined,
    ): Promise<JsonSchema | undefined> {
        if (explicitOutputSchema !== undefined || !reply || this.#resolvePersona === undefined) {
            return explicitOutputSchema;
        }
        const sessionMeta = await this.#db.envelope_get_session_by_id.get<{ persona: string | null }>({ id: sessionId });
        if (typeof sessionMeta?.persona !== "string" || sessionMeta.persona.length === 0) {
            return undefined;
        }
        const boundPersona = await this.#resolvePersona(workspaceId, sessionMeta.persona);
        return boundPersona?.outputSchema;
    }

    async #prepareMessage(
        workspaceId: number,
        sessionId: number,
        body: string,
        attachments: readonly MessageResource[] = [],
        envelope?: Readonly<Record<string, unknown>>,
        actor?: ExteriorActorProfile,
        deliveryFlags?: { readonly reply: boolean; readonly wake: boolean },
        outputSchema?: JsonSchema,
        traceContext?: TraceContextCarrier,
        deliveryKind?: "message" | "event",
    ): Promise<{ body: string; evidence: MessageEvidence }> {
        const published = await MessageResources.publish(body, attachments, {
            db: this.#db, workspaceId, sessionId, loopId: 0, turnId: 0, writer: "_plurnk", signal: undefined,
            weigh: contentWeight, mimetypes: this.#mimetypes,
        });
        const nonDefaultActor = actor !== undefined && !isDefaultExteriorActor(actor.id) ? actor : undefined;
        const actorPrefix = nonDefaultActor !== undefined && !isDefaultExteriorActor(nonDefaultActor.handle)
            ? encodeURIComponent(nonDefaultActor.handle)
            : undefined;
        return { body: published.body, evidence: {
            ...(deliveryKind === "event" ? { kind: "event" as const } : {}),
            ...(nonDefaultActor === undefined ? {} : { actor: structuredClone(nonDefaultActor) }),
            ...(actorPrefix === undefined ? {} : { actorPrefix }),
            ...(envelope === undefined ? {} : { envelope: structuredClone(envelope) }),
            ...(published.attachments.length === 0 ? {} : { attachments: published.attachments }),
            ...(deliveryFlags !== undefined && !deliveryFlags.reply ? { reply: false, wake: deliveryFlags.wake } : {}),
            ...(outputSchema === undefined ? {} : { outputSchema: structuredClone(outputSchema) }),
            ...(traceContext === undefined ? {} : { traceContext: structuredClone(traceContext) }),
        } };
    }

    // {§connection-lifecycle} A message speaks for its loop's actor: a person's operation for that
    // person (or its explicitly attributed exterior actor on client SEND), as a thread message does;
    // any other loop for its session.
    async #messageSource(
        workspaceId: number,
        sourceLoopId: number,
        sourceSessionId: number,
        targetSessionId: number,
        explicitActor?: ExteriorActorInput,
    ): Promise<{ readonly source?: string; readonly actor?: ExteriorActorProfile }> {
        const person = await this.#db.envelope_client_operation_person.get<{ person: string }>({ loop_id: sourceLoopId });
        if (explicitActor !== undefined) {
            if (person === undefined) {
                throw new OperationFailureError(Results.failure(
                    "scheme:session",
                    "actor-not-allowed",
                    403,
                    "Model sessions speak only as their own session; actor is not permitted.",
                    {},
                    { operation: "send", retryable: false },
                ));
            }
            const defaultScheme = person.person.startsWith("mcp://") ? "mcp" : "acp";
            const parsed = parseExteriorActor(explicitActor, defaultScheme);
            if (parsed === null) {
                const formatted = formatExteriorActorInput(explicitActor);
                throw new OperationFailureError(Results.failure(
                    "scheme:session",
                    "actor-invalid",
                    400,
                    `actor '${formatted}' is not a valid exterior actor identifier.`,
                    {},
                    { operation: "send", actor: explicitActor, retryable: false },
                ));
            }
            return {
                source: parsed.uri,
                ...(!isDefaultExteriorActor(parsed.id)
                    ? {
                          actor: {
                              id: parsed.id,
                              handle: parsed.handle,
                              ...(parsed.name === undefined ? {} : { name: parsed.name }),
                          },
                      }
                    : {}),
            };
        }
        if (person !== undefined) {
            const parsedPerson = parseExteriorActor(person.person);
            return {
                source: person.person,
                ...(parsedPerson !== null && !isDefaultExteriorActor(parsedPerson.id)
                    ? { actor: { id: parsedPerson.id, handle: parsedPerson.id } }
                    : {}),
            };
        }
        if (sourceSessionId === targetSessionId) return {};
        const source = await this.#db.envelope_get_session_by_id.get<{
            workspace_id: number;
            name: string;
        }>({ id: sourceSessionId });
        if (source === undefined || source.workspace_id !== workspaceId) {
            throw new Error(
                `Session prompt source ${sourceSessionId} does not belong to workspace ${workspaceId}.`,
            );
        }
        return { source: SessionControlAddress.render(source.name) };
    }
}
