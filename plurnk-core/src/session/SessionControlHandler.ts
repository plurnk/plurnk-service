// WORK and FORK dispatch: the session creation and control statements, split out of Dispatcher.
import {
    EFFORTS,
    PROPOSAL_POLICIES,
    SESSION_VISIBILITIES,
    Validator,
    intersectSessionCapabilityScopes,
    isSessionVisibility,
    normalizeSessionCapabilityScope,
    type ApplicationPersonaProjection,
    type Effort,
    type ForkStatement,
    type JsonSchema,
    type ProposalPolicy,
    type SessionCapabilityScope,
    type SessionVisibility,
    type WorkStatement,
} from "@plurnk/plurnk-contracts";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import type { Db } from "../sql/Db.ts";
import ProposalPolicies from "./ProposalPolicies.ts";
import SessionCapabilities from "./SessionCapabilities.ts";
import SessionName, { SessionNameError, SessionNameConflictError } from "./SessionName.ts";
import SessionControlAddress from "./SessionControlAddress.ts";
import Fork from "./fork.ts";
import SessionOwners from "./SessionOwners.ts";
import SessionCap from "./session-cap.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import type { PlurnkSchemeContext } from "../schemes/scheme-types.ts";
import type { MessageOpener, SpawnGenerationOverride } from "../schemes/ChannelWrite.ts";
import type { DispatchResult } from "../loop/Dispatcher.ts";
import { OperationFailureError } from "../sql/results.ts";

export default class SessionControlHandler {
    readonly #db: Db;
    readonly #failure: (code: string, status: number, detail: string, fields?: Readonly<Record<string, unknown>>, extensions?: Readonly<Record<string, unknown>>) => DispatchResult;
    readonly #resolvePersona: ((workspaceId: number, personaName: string) => Promise<ApplicationPersonaProjection | null>) | undefined;
    readonly #preflightSpawn: ((args: {
        readonly workspaceId: number;
        readonly sourceLoopId: number;
        readonly spawn: boolean;
        readonly override: SpawnGenerationOverride;
    }) => Promise<void>) | undefined;

    constructor({ db, failure, resolvePersona, preflightSpawn }: {
        db: Db;
        failure: (code: string, status: number, detail: string, fields?: Readonly<Record<string, unknown>>, extensions?: Readonly<Record<string, unknown>>) => DispatchResult;
        resolvePersona?: (workspaceId: number, personaName: string) => Promise<ApplicationPersonaProjection | null>;
        preflightSpawn?: (args: {
            readonly workspaceId: number;
            readonly sourceLoopId: number;
            readonly spawn: boolean;
            readonly override: SpawnGenerationOverride;
        }) => Promise<void>;
    }) {
        this.#db = db;
        this.#failure = failure;
        this.#resolvePersona = resolvePersona;
        this.#preflightSpawn = preflightSpawn;
    }

    // WORK and FORK optionally name the child and carry its seed task in the body.
    // Their distinct fresh/branched histories are specified by {§session-scheme} and {§session-scheme}.
    async handleSessionControl(statement: WorkStatement | ForkStatement, ctx: PlurnkSchemeContext): Promise<DispatchResult> {
        const address = statement.target === null ? null : SessionControlAddress.resolve(statement.target, statement.op);
        if (address !== null && !address.ok) return address.result;
        const name = address?.authority;
        try {
            if (name !== undefined) SessionName.assert(name); // {§session-scheme}
        } catch (error) {
            if (!(error instanceof SessionNameError)) throw error;
            return this.#failure(
                `session-${error.code}`,
                400,
                error.message,
                {},
                {
                    operation: statement.op,
                    session: error.sessionName,
                    recovery: error.recovery,
                    retryable: false,
                },
            );
        }
        if (ctx.injectSession === undefined) throw new Error("session control: injectSession capability absent");
        const denied = await SessionCap.deny(this.#db, ctx.workspaceId);
        if (denied !== null) return denied;
        const prompt = statement.body;
        // {§session-scheme} — the schema admits an empty body because a resource may
        // carry the prompt; by the time the statement reaches here the resource is composed in, so
        // an empty prompt is a real absence.
        if (prompt.trim() === "") {
            return this.#failure("spawn-prompt-empty", 422, `${statement.op} has no prompt text.`, {}, {
                operation: statement.op,
                recovery: `mcp({ server: "plurnk", tool: ${JSON.stringify(statement.op.toLowerCase())}, aside: "...", arguments: { text: "..." } })`,
                retryable: false,
            });
        }

        let validatedOutputSchema: JsonSchema | undefined;
        if (statement.outputSchema !== undefined) {
            const checked = Validator.validateOutputSchemaDefinition(statement.outputSchema);
            if (!checked.ok) {
                return this.#failure(
                    "output-schema-invalid-definition",
                    400,
                    `Invalid outputSchema on ${statement.op}: ${checked.detail}`,
                    {},
                    {
                        operation: statement.op,
                        field: "outputSchema",
                        retryable: false,
                    },
                );
            }
            validatedOutputSchema = checked.schema;
        }

        const hasSpawnOptions =
            statement.persona !== undefined ||
            statement.model !== undefined ||
            statement.effort !== undefined ||
            statement.scopes !== undefined;

        // {§session-scheme} — work to a name a session holds is the voice door ({§session-scheme}):
        // the body is that session's message and nothing is created.
        if (statement.op === "work" && name !== undefined) {
            const held = await this.#db.session_resolve_by_name.get<{ id: number }>({ workspace_id: ctx.workspaceId, name });
            if (held !== undefined) {
                if (hasSpawnOptions) return this.#existingSessionOptionsFailure(name);
                return this.#message(ctx, name, held.id, prompt, validatedOutputSchema);
            }
        }

        let donorSession: { readonly id: number; readonly name: string } | undefined;
        if (statement.op === "fork" && statement.from !== undefined && statement.from !== null) {
            const donorAddress = SessionControlAddress.resolve(statement.from, "fork");
            if (!donorAddress.ok) return donorAddress.result;
            let donorName: string;
            try {
                donorName = SessionName.assert(donorAddress.authority);
            } catch (error) {
                if (!(error instanceof SessionNameError)) throw error;
                return this.#failure(
                    `session-${error.code}`,
                    400,
                    error.message,
                    {},
                    {
                        operation: "fork",
                        field: "from",
                        session: error.sessionName,
                        recovery: error.recovery,
                        retryable: false,
                    },
                );
            }
            const donorRow = await this.#db.envelope_get_session_by_name.get<{ id: number; origin: string }>({
                workspace_id: ctx.workspaceId,
                name: donorName,
            });
            if (donorRow === undefined || donorRow.origin !== "model") {
                return this.#failure(
                    "fork-donor-not-found",
                    404,
                    `Donor session '${donorName}' does not exist in this workspace.`,
                    {},
                    {
                        operation: "fork",
                        session: donorName,
                        retryable: false,
                    },
                );
            }
            const callerSessionId = ctx.client === undefined ? ctx.sessionId : ctx.client.contextSessionId;
            if (donorRow.id !== callerSessionId && !(await Fork.isQuiescent(this.#db, donorRow.id))) {
                return this.#failure(
                    "donor-busy",
                    425,
                    `Donor session '${donorName}' has active work.`,
                    {},
                    {
                        operation: "fork",
                        session: donorName,
                        recovery: 'mcp({ server: "plurnk", tool: "wait", aside: "...", arguments: {} })',
                        retryable: true,
                    },
                );
            }
            donorSession = { id: donorRow.id, name: donorName };
        }

        let matchedPersona: ApplicationPersonaProjection | null = null;
        if (statement.persona !== undefined) {
            matchedPersona = (await this.#resolvePersona?.(ctx.workspaceId, statement.persona)) ?? null;
            if (matchedPersona === null) {
                return this.#failure(
                    "persona-not-found",
                    404,
                    `Persona '${statement.persona}' does not exist or is disabled in this workspace.`,
                    {},
                    {
                        operation: statement.op,
                        persona: statement.persona,
                        retryable: false,
                    },
                );
            }
        } else if (statement.op === "work" && ctx.client !== undefined) {
            // {§persona-discovery} {§operator-config-precedence}: client-originated `work` mints a root session
            // and inherits PLURNK_PERSONA when enabled; model-spawned child `work` stays neutral.
            const defaultPersona = (await WorkspaceConfig.readEffectiveKey(this.#db, ctx.workspaceId, "PLURNK_PERSONA"))?.trim() ?? "";
            if (defaultPersona.length > 0 && defaultPersona !== "none") {
                matchedPersona = (await this.#resolvePersona?.(ctx.workspaceId, defaultPersona)) ?? null;
            }
        }

        let explicitEffort: Effort | undefined;
        if (statement.effort !== undefined) {
            try {
                explicitEffort = Validator.assertEffort(statement.effort);
            } catch (cause) {
                return this.#failure(
                    "effort-invalid",
                    400,
                    cause instanceof Error ? cause.message : "The effort is invalid.",
                    {},
                    {
                        operation: statement.op,
                        field: "effort",
                        effort: statement.effort,
                        recovery: `Select a valid effort: ${EFFORTS.join(", ")}.`,
                        retryable: false,
                    },
                );
            }
        }

        const effectiveModel = statement.model ?? matchedPersona?.model;
        const spawnOverride: SpawnGenerationOverride | undefined =
            effectiveModel !== undefined || explicitEffort !== undefined || matchedPersona?.effort !== undefined
                ? {
                      ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
                      ...(explicitEffort === undefined ? {} : { explicitEffort }),
                      ...(matchedPersona?.effort === undefined ? {} : { personaEffort: matchedPersona.effort }),
                  }
                : undefined;

        if (spawnOverride !== undefined && this.#preflightSpawn !== undefined) {
            try {
                await this.#preflightSpawn({
                    workspaceId: ctx.workspaceId,
                    sourceLoopId: ctx.loopId,
                    spawn: ctx.client === undefined,
                    override: spawnOverride,
                });
            } catch (cause) {
                if (cause instanceof OperationFailureError) return cause.result;
                throw cause;
            }
        }

        let sessionId: number;
        try {
            const created = await this.#createSession(statement, ctx, name, matchedPersona, donorSession?.id);
            if ("status" in created) return created;
            sessionId = created.id;
        } catch (error) {
            if (!(error instanceof SessionNameConflictError)) throw error;
            if (statement.op === "work") {
                // The name was claimed between the lookup and the claim: it is held now, so the body is its message.
                const held = await this.#db.session_resolve_by_name.get<{ id: number }>({ workspace_id: ctx.workspaceId, name: error.sessionName });
                if (held !== undefined) {
                    if (hasSpawnOptions) return this.#existingSessionOptionsFailure(error.sessionName);
                    return this.#message(ctx, error.sessionName, held.id, prompt, validatedOutputSchema);
                }
            }
            // {§session-scheme}: a branch needs a name no session holds; the live session is addressed, not re-spawned.
            return this.#failure(
                "session-name-conflict",
                409,
                error.message,
                {},
                {
                    operation: statement.op,
                    session: error.sessionName,
                    recovery: `mcp({ server: "plurnk", tool: "send", aside: "...", arguments: { target: ${JSON.stringify(`session://${error.sessionName}`)}, text: "..." } })`,
                    retryable: false,
                },
            );
        }
        const session = await this.#db.session_get.get<{ name: string; model_route_id: number | null }>({ id: sessionId });
        if (session === undefined) throw new Error("session control: created session was not found");
        const opener = SessionControlHandler.opener(ctx);
        const inheritFromCallerLoop =
            ctx.client === undefined &&
            (donorSession === undefined || donorSession.id === ctx.sessionId || session.model_route_id === null);
        const { message } = await ctx.injectSession({
            workspaceId: ctx.workspaceId,
            sessionId,
            sourceLoopId: ctx.loopId,
            prompt,
            created: true,
            // {§session-model-selection} A model's child inherits its loop's model unless branching a distinct donor that already holds a model policy; a session a person starts runs its own.
            ...(inheritFromCallerLoop ? { spawn: true } as const : {}),
            ...(spawnOverride === undefined ? {} : { spawnOverride }),
            ...(opener === undefined ? {} : { opener }),
            ...(validatedOutputSchema === undefined ? {} : { outputSchema: validatedOutputSchema }),
        });
        return { status: 200, body: session.name, attrs: { session: SessionControlAddress.render(session.name), ...(opener === undefined ? {} : { message }) } };
    }

    #existingSessionOptionsFailure(name: string): DispatchResult {
        return this.#failure(
            "spawn-options-existing-session",
            409,
            `Session '${name}' already exists; persona, model, effort, and scopes apply only when creating a new session.`,
            {},
            {
                operation: "work",
                session: name,
                recovery: `mcp({ server: "plurnk", tool: "work", aside: "...", arguments: { target: ${JSON.stringify(`session://${name}`)}, text: "..." } })`,
                retryable: false,
            },
        );
    }

    // {§loop-completion} A session's own operation opens the obligation its message carries; a person's act opens none
    // of a session's, since the voice is the person's ({§connection-lifecycle}).
    static opener(ctx: PlurnkSchemeContext): MessageOpener | undefined {
        return ctx.client === undefined && ctx.sequence !== undefined ? { turnId: ctx.turnId, sequence: ctx.sequence } : undefined;
    }

    // {§session-scheme} — the message takes the receiver as it is.
    async #message(
        ctx: PlurnkSchemeContext,
        name: string,
        sessionId: number,
        prompt: string,
        outputSchema?: JsonSchema,
    ): Promise<DispatchResult> {
        if (ctx.injectSession === undefined) throw new Error("session control: injectSession capability absent");
        const opener = SessionControlHandler.opener(ctx);
        const { message } = await ctx.injectSession({
            workspaceId: ctx.workspaceId,
            sessionId,
            sourceLoopId: ctx.loopId,
            prompt,
            ...(opener === undefined ? {} : { opener }),
            ...(outputSchema === undefined ? {} : { outputSchema }),
        });
        return { status: 200, body: name, attrs: { session: SessionControlAddress.render(name), delivered: "message", ...(opener === undefined ? {} : { message }) } };
    }

    async #resolveCascadeVisibility(workspaceId: number): Promise<SessionVisibility> {
        const raw = (await WorkspaceConfig.readEffectiveKey(this.#db, workspaceId, "PLURNK_SESSION_VISIBILITY"))?.trim();
        if (raw === undefined || raw.length === 0) return "workspace";
        if (!isSessionVisibility(raw)) {
            throw new ConfigurationError(
                "PLURNK_SESSION_VISIBILITY",
                `PLURNK_SESSION_VISIBILITY must be one of ${SESSION_VISIBILITIES.join(", ")}; got ${JSON.stringify(raw)}.`,
            );
        }
        return raw;
    }

    // {§machine-processes} Every session work or fork creates is a model's. A model's is its child; a
    // person's operation acts for them ({§connection-lifecycle}): their work starts a root session they
    // own, and their fork branches the session they act for.
    async #createSession(
        statement: WorkStatement | ForkStatement,
        ctx: PlurnkSchemeContext,
        name: string | undefined,
        matchedPersona: ApplicationPersonaProjection | null,
        donorSessionId?: number,
    ): Promise<{ readonly id: number } | DispatchResult> {
        const effective = await SessionCapabilities.resolveEffective(this.#db, ctx);
        const childCheck = await SessionCapabilities.resolveChildScope({
            db: this.#db,
            op: statement.op,
            callerSessionId: effective.sessionId,
            callerScope: effective.scope,
            ...(statement.scopes === undefined ? {} : { requestedScopes: statement.scopes }),
            ...(donorSessionId === undefined ? {} : { donorSessionId }),
        });
        if (!childCheck.ok) return childCheck.result;
        let childScope: SessionCapabilityScope = childCheck.scope;
        if (matchedPersona?.scopes !== undefined) {
            const personaScope = normalizeSessionCapabilityScope(matchedPersona.scopes);
            if (!personaScope.ok) {
                return SessionCapabilities.invalidScopeFailure(statement.op, personaScope.malformedScopes);
            }
            childScope = intersectSessionCapabilityScopes(personaScope.scope, childScope);
        }
        const persona = matchedPersona?.name;

        const claim = (options: {
            workspaceId: number;
            parentSessionId?: number;
            owner?: string;
            persona?: string;
            proposalPolicy?: ProposalPolicy | null;
            capabilityScope?: SessionCapabilityScope;
            visibility?: SessionVisibility;
        }) => name === undefined
            ? SessionName.claimAuto(this.#db, options)
            : SessionName.claimNamed(this.#db, name, options);
        if (ctx.client === undefined) {
            const policyRow = await this.#db.session_spawn_proposal_policy.get<{
                session_proposal_policy: ProposalPolicy | null;
                loop_proposal_policy: ProposalPolicy | null;
                workspace_proposal_policy: string | null;
            }>({
                session_id: ctx.sessionId,
                loop_id: ctx.loopId,
            });
            const workspacePolicy =
                PROPOSAL_POLICIES.find((candidate) => candidate === policyRow?.workspace_proposal_policy) ?? null;
            const donorRow =
                statement.op === "fork" && donorSessionId !== undefined && donorSessionId !== ctx.sessionId
                    ? await this.#db.session_capability_by_id.get<{ proposal_policy: ProposalPolicy | null }>({
                          id: donorSessionId,
                      })
                    : undefined;
            const childProposalPolicy = ProposalPolicies.resolveChildProposalPolicy({
                workspacePolicy,
                parentSessionPolicy: policyRow?.session_proposal_policy ?? null,
                sourceLoopPolicy: policyRow?.loop_proposal_policy ?? null,
                ...(donorRow === undefined ? {} : { donorSessionPolicy: donorRow.proposal_policy }),
            });
            if (statement.op === "fork") {
                return {
                    id: await Fork.fork(
                        this.#db,
                        ctx.sessionId,
                        name,
                        persona,
                        {
                            ...(donorSessionId === undefined ? {} : { sourceSessionId: donorSessionId }),
                            proposalPolicy: childProposalPolicy,
                            capabilityScope: childScope,
                            ...(matchedPersona?.visibility === undefined ? {} : { visibility: matchedPersona.visibility }),
                        },
                    ),
                };
            }
            const parent = await this.#db.session_get.get<{ workspace_id: number }>({ id: ctx.sessionId });
            if (parent?.workspace_id !== ctx.workspaceId) throw new Error("session control: parent is absent from this workspace");
            const visibility = matchedPersona?.visibility ?? await this.#resolveCascadeVisibility(ctx.workspaceId);
            return claim({
                workspaceId: ctx.workspaceId,
                parentSessionId: ctx.sessionId,
                proposalPolicy: childProposalPolicy,
                capabilityScope: childScope,
                visibility,
                ...(persona === undefined ? {} : { persona }),
            });
        }
        if (statement.op === "fork") {
            const acted = ctx.client.contextSessionId ?? donorSessionId ?? null;
            if (acted === null) {
                return this.#failure("fork-unaddressed", 404, "This client operation acts for no session, so fork has no log to branch.", {}, {
                    operation: "fork", retryable: false,
                });
            }
            return {
                id: await Fork.fork(
                    this.#db,
                    acted,
                    name,
                    persona,
                    {
                        ...(donorSessionId === undefined ? {} : { sourceSessionId: donorSessionId }),
                        capabilityScope: childScope,
                        ...(matchedPersona?.visibility === undefined ? {} : { visibility: matchedPersona.visibility }),
                    },
                ),
            };
        }
        const person = await this.#db.envelope_client_operation_person.get<{ person: string }>({ loop_id: ctx.loopId });
        if (person === undefined) throw new Error("session control: a client operation's loop names no person");
        await SessionOwners.admit(this.#db, ctx.workspaceId, person.person);
        const visibility = matchedPersona?.visibility ?? await this.#resolveCascadeVisibility(ctx.workspaceId);
        return claim({
            workspaceId: ctx.workspaceId,
            owner: person.person,
            capabilityScope: childScope,
            visibility,
            ...(persona === undefined ? {} : { persona }),
        });
    }
}
