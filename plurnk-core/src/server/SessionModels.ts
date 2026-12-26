// The session's model: which provider, model and effort a session or loop runs on — the durable selection and its
// spawn override, their client get/set surface, per-turn loop policy resolution, and the catalog a client lists.
// Split out of Daemon, which keeps the delegating entry points.
import type { Db } from "../sql/Db.ts";
import type { SpawnGenerationOverride } from "../schemes/ChannelWrite.ts";
import type { CurationOverflow } from "../packet/PacketBuilder.ts";
import type { Provider, ProviderSpec } from "@plurnk/plurnk-providers";
import { projectModelRoute, routeForSpec, specForRoute } from "./model-route.ts";
import {
    EFFORTS,
    Validator,
    type ApplicationProviderAlias,
    type Effort,
    type ModelCatalogPage,
    type ModelCatalogQuery,
    type ModelRoute,
} from "@plurnk/plurnk-contracts";
import {
    candidatesOfSpec,
    formatModelReadinessCauses,
    parseAliasesFromEnv,
    ProviderError,
    resolveActiveRoute,
    resolveActiveRouteChain,
    resolveChildRoute,
    routeReadiness,
    selectorNeedsAliases,
    UnsupportedEffortError,
} from "@plurnk/plurnk-providers";
import ConfigurationError from "@plurnk/plurnk-meta/configuration-error";
import { GuardBlockedError } from "@plurnk/plurnk-meta";
import OperatorConfig from "../config/OperatorConfig.ts";
import ProviderInstantiate from "../loop/ProviderInstantiate.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import { resolveLoopRoute } from "./loop-model.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import { daemonFailure, modelRouteLabel } from "./daemon-results.ts";
import ClientInput from "./client-input.ts";
import { isolateTieredEndpointCredentials, listModelCatalog } from "./model-catalog.ts";

export type EffortSource = "default" | "explicit";
export type SessionGenerationPolicyRow = {
    model_route_id: number | null;
    child_model_route_id: number | null;
    effort: Effort | null;
    // {§session-model-selection} — `explicit` only through session.effort.set.
    effort_source: EffortSource;
};
type LoopGenerationPolicy = {
    providerSpec: ProviderSpec;
    childProviderSpec: ProviderSpec | null;
    effort: Effort;
};

// {§operation-results} A session with no model to run, whether a selection or a loop found none.
const providerNotConfigured = (): OperationFailureError => new OperationFailureError(Results.failure(
    "daemon:provider",
    "not-configured",
    501,
    "No provider is configured for this session.",
    {},
    {
        stage: "provider-selection",
        recovery: "Select a session model or set PLURNK_MODEL.",
        retryable: false,
    },
));

const scrubProviderDiagnostic = (
    cause: unknown,
    env: NodeJS.ProcessEnv,
    secretKeys?: ReadonlySet<string>,
): string | null => {
    const raw = cause instanceof Error ? cause.message.trim() : typeof cause === "string" ? cause.trim() : "";
    if (raw.length === 0) return null;
    let scrubbed = raw
        .replace(/(https?:\/\/)([^/?#@\s]+)@/giu, "$1<redacted>@")
        .replace(/\b(Bearer|Basic|Token)\s+\S+/giu, "$1 <redacted>");
    for (const [key, value] of Object.entries(env)) {
        if (
            typeof value === "string"
            && value.length >= 4
            && (OperatorConfig.isSecretKey(key, env) || secretKeys?.has(key) === true)
        ) {
            scrubbed = scrubbed.replaceAll(value, "<redacted>");
        }
    }
    return scrubbed;
};

export default class SessionModels {
    readonly #db: Db;
    // The boot provider, whose input capacity the active alias reports ({§acp-status-descendants}).
    readonly #provider: Provider | null;
    // {§notifications} Told of each write that changed a session's stored policy.
    readonly #policyChanged: (sessionId: number) => Promise<void>;
    // {§session-model-selection} Measures whether the session's current curated context fits a target model's budget.
    readonly #sessionCurationOverflow: (sessionId: number, provider: Provider) => Promise<CurationOverflow | null>;
    readonly #serviceOwnedKeys: (() => ReadonlySet<string>) | undefined;
    readonly #workspaceOwnedKeys:
        | ((workspaceId: number) => Promise<{
              readonly keys: ReadonlySet<string>;
              readonly secretKeys: ReadonlySet<string>;
          }>)
        | undefined;
    readonly #hostEnv: (() => NodeJS.ProcessEnv) | undefined;
    // Serialize policy read-validate-write operations per session so concurrent updates commit and announce in order.
    readonly #policyLocks = new Map<number, Promise<unknown>>();
    // Ordered candidate chain for inline multi-route session selections (`rtx5070,deepseek`).
    readonly #sessionRouteChains = new Map<number, readonly ProviderSpec[]>();

    constructor({
        db,
        provider,
        policyChanged = async () => {},
        sessionCurationOverflow = async () => null,
        serviceOwnedKeys,
        workspaceOwnedKeys,
        hostEnv,
    }: {
        db: Db;
        provider: Provider | null;
        policyChanged?: (sessionId: number) => Promise<void>;
        sessionCurationOverflow?: (sessionId: number, provider: Provider) => Promise<CurationOverflow | null>;
        serviceOwnedKeys?: () => ReadonlySet<string>;
        workspaceOwnedKeys?: (workspaceId: number) => Promise<{
            readonly keys: ReadonlySet<string>;
            readonly secretKeys: ReadonlySet<string>;
        }>;
        hostEnv?: () => NodeJS.ProcessEnv;
    }) {
        this.#db = db;
        this.#provider = provider;
        this.#policyChanged = policyChanged;
        this.#sessionCurationOverflow = sessionCurationOverflow;
        this.#serviceOwnedKeys = serviceOwnedKeys;
        this.#workspaceOwnedKeys = workspaceOwnedKeys;
        this.#hostEnv = hostEnv;
    }

    #withPolicyLock<T>(sessionId: number, write: () => Promise<T>): Promise<T> {
        const previous = this.#policyLocks.get(sessionId) ?? Promise.resolve();
        const run = previous.then(write, write);
        const tail = run.catch(() => {});
        this.#policyLocks.set(sessionId, tail);
        void tail.then(() => {
            if (this.#policyLocks.get(sessionId) === tail) this.#policyLocks.delete(sessionId);
        });
        return run;
    }

    async #resolveSessionWorkspaceId(sessionId: number, workspaceId?: number): Promise<number | undefined> {
        if (workspaceId !== undefined) return workspaceId;
        const row = await this.#db.envelope_get_session_by_id.get<{ workspace_id: number }>({ id: sessionId });
        return row?.workspace_id;
    }

    persistGenerationPolicy(
        sessionId: number,
        policy: SessionGenerationPolicyRow,
        options?: { readonly spawn?: boolean; readonly workspaceId?: number },
    ): Promise<readonly Effort[]> {
        return this.#withPolicyLock(sessionId, () => this.#persistPolicy(sessionId, policy, options));
    }

    async #persistPolicy(
        sessionId: number,
        policy: SessionGenerationPolicyRow,
        options?: { readonly spawn?: boolean; readonly workspaceId?: number },
    ): Promise<readonly Effort[]> {
        const workspaceId = await this.#resolveSessionWorkspaceId(sessionId, options?.workspaceId);
        const supportedEfforts = await this.supportedEfforts(policy, workspaceId);
        const stored = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: sessionId });
        if (options?.spawn !== true && policy.model_route_id !== null && stored?.model_route_id !== policy.model_route_id) {
            await this.#assertContextFitsModel(sessionId, policy.model_route_id, policy.effort ?? undefined, workspaceId);
        }
        const updated = await this.#db.session_generation_policy_update.get({ id: sessionId, ...policy });
        if (updated === undefined) {
            throw new Error(`session ${sessionId}: generation policy row missing`);
        }
        // {§notifications} A write that changed the stored policy is announced; one that changed nothing is not.
        if (stored === undefined || stored.model_route_id !== policy.model_route_id || stored.child_model_route_id !== policy.child_model_route_id
            || stored.effort !== policy.effort || stored.effort_source !== policy.effort_source) await this.#policyChanged(sessionId);
        return supportedEfforts;
    }

    // {§session-model-selection} — a model switch cannot select a model whose calibrated budget cannot hold
    // the session's current context; the session curates first or chooses a larger model.
    async #assertContextFitsModel(
        sessionId: number,
        routeId: number,
        effort: Effort | undefined,
        workspaceId?: number,
    ): Promise<void> {
        const spec = await specForRoute(this.#db, routeId);
        if (spec === null) throw new Error(`model route ${routeId} is missing`);
        const provider = await this.providerForPolicy(spec, effort, workspaceId);
        const overflow = await this.#sessionCurationOverflow(sessionId, provider);
        if (overflow === null) return;
        throw daemonFailure(
            "daemon:provider",
            "context-exceeds-model-budget",
            413,
            `Current context (${overflow.weight} tokens) does not fit in ${modelRouteLabel(spec)} (budget: ${overflow.budget} tokens).`,
            {
                sessionId,
                ...(spec.alias === undefined ? {} : { alias: spec.alias }),
                provider: spec.provider,
                model: spec.model,
                tokens: overflow.weight,
                budget: overflow.budget,
                excess: overflow.excess,
                stage: "model-selection",
                recovery: `Curate context below ${overflow.budget} tokens or select a larger model.`,
                retryable: false,
            },
        );
    }

    async supportedEfforts(policy: SessionGenerationPolicyRow, workspaceId?: number): Promise<readonly Effort[]> {
        if (policy.model_route_id === null) return [];
        const spec = await specForRoute(this.#db, policy.model_route_id);
        if (spec === null) throw new Error(`model route ${policy.model_route_id} is missing`);
        const provider = await this.providerForPolicy(spec, policy.effort ?? undefined, workspaceId);
        return provider.supportedEfforts;
    }

    async #workspaceEnv(workspaceId?: number): Promise<NodeJS.ProcessEnv> {
        if (workspaceId === undefined) return process.env;
        return WorkspaceConfig.resolve(this.#db, workspaceId);
    }

    // {§session-model-selection} — a model session owns one durable model. An explicit
    // selector persists onto the session; an omitted selector resolves the session's
    // durable model, seeded once from the workspace/service/host default. A deliberately modelless
    // daemon leaves the session unset until an explicit selection arrives.
    resolveSessionModel(
        sessionId: number,
        selector: string | undefined,
        chosen?: Effort,
        workspaceId?: number,
    ): Promise<{ providerSpec: ProviderSpec; effort: Effort; effortSource: EffortSource } | null> {
        return this.#withPolicyLock(sessionId, () => this.#resolveModelUnlocked(sessionId, selector, chosen, workspaceId));
    }

    async #resolveModelUnlocked(
        sessionId: number,
        selector: string | undefined,
        chosen?: Effort,
        workspaceId?: number,
    ): Promise<{ providerSpec: ProviderSpec; effort: Effort; effortSource: EffortSource } | null> {
        const session = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: sessionId });
        if (session === undefined) throw new Error(`session ${sessionId}: model route row missing`);
        const effectiveWsId = await this.#resolveSessionWorkspaceId(sessionId, workspaceId);
        const env = await this.#workspaceEnv(effectiveWsId);
        if (selector !== undefined) {
            const spec = this.#resolveLoopProvider(selector, env);
            if (spec === null) return null;
            // {§session-model-selection} — switching models derives the target route's configured default effort
            // unless an explicit effort is chosen alongside the selector.
            const effort = chosen ?? this.#configuredEffort(spec, env);
            const effortSource: EffortSource = chosen !== undefined ? "explicit" : "default";
            const candidates = candidatesOfSpec(spec);
            for (const fallbackSpec of candidates.slice(1)) {
                await this.#fallbackProviderForPolicy(fallbackSpec, effort, env, effectiveWsId);
            }
            await this.#persistPolicy(sessionId, {
                model_route_id: await routeForSpec(this.#db, spec),
                child_model_route_id: session.child_model_route_id,
                effort,
                effort_source: effortSource }, { workspaceId: effectiveWsId });
            if (candidates.length > 1) {
                this.#sessionRouteChains.set(sessionId, candidates);
            } else {
                this.#sessionRouteChains.delete(sessionId);
            }
            return { providerSpec: spec, effort, effortSource };
        }
        if (session.model_route_id !== null) {
            if (session.effort === null) {
                throw new Error(`session ${sessionId}: durable model has no effort`);
            }
            const spec = await specForRoute(this.#db, session.model_route_id);
            if (spec === null) throw new Error(`session ${sessionId}: model route is missing`);
            await this.providerForPolicy(spec, session.effort, effectiveWsId);
            return { providerSpec: spec, effort: session.effort, effortSource: session.effort_source };
        }
        const spec = this.#configured(() => resolveActiveRoute(env));
        if (spec !== null) {
            const effort = this.#configuredEffort(spec, env);
            await this.#persistPolicy(sessionId, {
                model_route_id: await routeForSpec(this.#db, spec),
                child_model_route_id: session.child_model_route_id,
                effort,
                effort_source: "default" }, { workspaceId: effectiveWsId });
            return { providerSpec: spec, effort, effortSource: "default" };
        }
        return null;
    }

    // {§session-model-selection} — the persistent child model override. An explicit child
    // selector persists onto the session (null clears it back to inherit); an omitted
    // selector resolves the persisted override, seeded once from the workspace/service/host
    // PLURNK_MODEL_CHILD default (unless preserving an open loop's child model policy on injection).
    resolveSessionChildModel(sessionId: number, childSelector: string | null | undefined, workspaceId?: number): Promise<ProviderSpec | null> {
        return this.#withPolicyLock(sessionId, () => this.#resolveChildModelUnlocked(sessionId, childSelector, true, workspaceId));
    }

    async #resolveChildModelUnlocked(
        sessionId: number,
        childSelector: string | null | undefined,
        seedDefaultWhenUnset: boolean,
        workspaceId?: number,
    ): Promise<ProviderSpec | null> {
        const session = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: sessionId });
        if (session === undefined) throw new Error(`session ${sessionId}: model route row missing`);
        const effectiveWsId = await this.#resolveSessionWorkspaceId(sessionId, workspaceId);
        const env = await this.#workspaceEnv(effectiveWsId);
        if (childSelector !== undefined) {
            const spec = childSelector === null
                ? null
                : this.#resolveLoopProvider(childSelector, env);
            if (spec !== null) {
                await this.providerForPolicy(spec, this.#configuredEffort(spec, env), effectiveWsId);
            }
            await this.#persistPolicy(sessionId, {
                model_route_id: session.model_route_id,
                child_model_route_id: spec === null ? null : await routeForSpec(this.#db, spec),
                effort: session.effort,
                effort_source: session.effort_source }, { workspaceId: effectiveWsId });
            return spec;
        }
        if (session.child_model_route_id !== null) {
            const spec = await specForRoute(this.#db, session.child_model_route_id);
            if (spec === null) throw new Error(`session ${sessionId}: child model route is missing`);
            await this.providerForPolicy(spec, this.#configuredEffort(spec, env), effectiveWsId);
            return spec;
        }
        if (!seedDefaultWhenUnset) return null;
        const spec = this.#configured(() => resolveChildRoute(env));
        if (spec !== null) {
            await this.providerForPolicy(spec, this.#configuredEffort(spec, env), effectiveWsId);
            await this.#persistPolicy(sessionId, {
                model_route_id: session.model_route_id,
                child_model_route_id: await routeForSpec(this.#db, spec),
                effort: session.effort,
                effort_source: session.effort_source }, { workspaceId: effectiveWsId });
        }
        return spec;
    }

    // {§session-model-selection}: read-only preflight before preparing message attachments so an unconfigured
    // session fails with 501 before allocating attachment entries.
    async assertRunLoopConfigured(workspaceId: number, sessionId: number, selector: string | undefined): Promise<void> {
        const env = await this.#workspaceEnv(workspaceId);
        if (selector !== undefined) {
            if (this.#resolveLoopProvider(selector, env) === null) throw providerNotConfigured();
            return;
        }
        const session = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: sessionId });
        if (session === undefined) throw new Error(`session ${sessionId}: model route row missing`);
        if (session.model_route_id !== null) return;
        if (this.#configured(() => resolveActiveRoute(env)) === null) throw providerNotConfigured();
    }

    // {§session-model-selection}: resolve and persist runLoop's generation policy once loop admission checks pass.
    // On an injection into an open loop, an omitted childSelector preserves the loop's existing spawn policy.
    applyRunLoopPolicy(args: {
        workspaceId: number;
        sessionId: number;
        selector: string | undefined;
        childSelector: string | null | undefined;
        activeLoopId: number | undefined;
    }): Promise<{ providerSpec: ProviderSpec; effort: Effort; childProviderSpec: ProviderSpec | null }> {
        return this.#withPolicyLock(args.sessionId, async () => {
            const generationPolicy = await this.#resolveModelUnlocked(args.sessionId, args.selector, undefined, args.workspaceId);
            if (generationPolicy === null) throw providerNotConfigured();
            const childProviderSpec = await this.#resolveChildModelUnlocked(
                args.sessionId,
                args.childSelector,
                args.activeLoopId === undefined,
                args.workspaceId,
            );
            return {
                providerSpec: generationPolicy.providerSpec,
                effort: generationPolicy.effort,
                childProviderSpec,
            };
        });
    }


    // Resolve eagerly so runLoop fails before enqueue when the selected route
    // and durable effort cannot compose. The drain later retrieves
    // this cached handle from the loop's immutable snapshot.
    async providerForPolicy(
        rawSpec: ProviderSpec,
        effort?: Effort,
        workspaceId?: number,
    ): Promise<Provider> {
        const env = await this.#workspaceEnv(workspaceId);
        const wsOwned = workspaceId === undefined || this.#workspaceOwnedKeys === undefined
            ? undefined
            : await this.#workspaceOwnedKeys(workspaceId);
        const spec = this.#primaryLeafSpec(rawSpec, env);
        try {
            const serviceKeys = this.#serviceOwnedKeys?.() ?? new Set<string>();
            const hostEnv = this.#hostEnv?.() ?? process.env;
            const {
                env: effectiveEnv,
                governingEndpointKey,
                requiredScope,
            } = isolateTieredEndpointCredentials(
                spec.provider,
                spec.alias,
                env,
                {
                    serviceOwnedKeys: serviceKeys,
                    workspaceOwnedKeys: wsOwned?.keys,
                    secretKeys: wsOwned?.secretKeys,
                    hostEnv,
                },
            );
            if (governingEndpointKey !== undefined && requiredScope !== undefined) {
                const readiness = routeReadiness(spec, effectiveEnv);
                if (readiness !== null && !readiness.ready) {
                    const required = formatModelReadinessCauses(readiness);
                    const detail = requiredScope === "workspace"
                        ? `Endpoint or credential override '${governingEndpointKey}' is configured at workspace scope, so ${required} must also be configured at workspace scope; outer host or service credentials are never sent to workspace-configured endpoints.`
                        : `Endpoint override '${governingEndpointKey}' is configured at service scope, so ${required} must also be configured at service scope; host credentials are never sent to client-configured endpoints.`;
                    throw daemonFailure(
                        "daemon:provider",
                        "credential-scope-mismatch",
                        403,
                        detail,
                        {
                            ...(spec.alias === undefined ? {} : { alias: spec.alias }),
                            provider: spec.provider,
                            model: spec.model,
                            endpointKey: governingEndpointKey,
                            requiredScope,
                            stage: "provider-selection",
                            recovery: `Configure the required credential at ${requiredScope} scope, or unset '${governingEndpointKey}'.`,
                            retryable: false,
                        },
                    );
                }
            }
            return await ProviderInstantiate.instantiateProvider(
                spec,
                effectiveEnv,
                effort,
            );
        } catch (cause) {
            if (cause instanceof OperationFailureError) throw cause;
            if (cause instanceof ConfigurationError) throw new OperationFailureError(Results.configurationFailure(cause), { cause });
            if (
                cause instanceof GuardBlockedError
                || (cause instanceof ProviderError && cause.kind === "unauthorized" && cause.problem.status === 403)
            ) {
                throw daemonFailure(
                    "daemon:provider",
                    "provider-url-forbidden",
                    403,
                    cause.message,
                    {
                        ...(spec.alias === undefined ? {} : { alias: spec.alias }),
                        provider: spec.provider,
                        model: spec.model,
                        stage: "provider-selection",
                        retryable: false,
                    },
                );
            }
            if (cause instanceof UnsupportedEffortError) {
                throw daemonFailure(
                    "daemon:provider",
                    "effort-unsupported",
                    409,
                    `${modelRouteLabel(spec)} does not support effort '${cause.policy}'.`,
                    {
                        ...(spec.alias === undefined ? {} : { alias: spec.alias }),
                        provider: spec.provider,
                        model: spec.model,
                        effort: cause.policy,
                        supportedEfforts: cause.supported,
                        stage: "provider-selection",
                        recovery: `Select one of the provider's supported efforts: ${cause.supported.join(", ")}.`,
                        retryable: false },
                );
            }
            console.error(`${modelRouteLabel(spec)} could not be instantiated:`, cause);
            const diagnostic = scrubProviderDiagnostic(cause, { ...env, ...this.#hostEnv?.() }, wsOwned?.secretKeys);
            throw daemonFailure(
                "daemon:provider",
                "provider-unavailable",
                503,
                `${modelRouteLabel(spec)} is unavailable.`,
                {
                    ...(spec.alias === undefined ? {} : { alias: spec.alias }),
                    provider: spec.provider,
                    model: spec.model,
                    stage: "provider-selection",
                    ...(diagnostic === null ? {} : { diagnostic }),
                    retryable: false },
            );
        }
    }


    // {§session-model-selection}: resolve identity without provider setup.
    #resolveLoopProvider(selector: string, env: NodeJS.ProcessEnv = process.env): ProviderSpec | null {
        return this.#configured(() => resolveLoopRoute(selector, selectorNeedsAliases(selector) ? parseAliasesFromEnv(env) : []));
    }

    async #fallbackProviderForPolicy(
        spec: ProviderSpec,
        sessionEffort: Effort,
        env: NodeJS.ProcessEnv,
        workspaceId?: number,
    ): Promise<Provider> {
        try {
            return await this.providerForPolicy(spec, sessionEffort, workspaceId);
        } catch (cause) {
            if (
                cause instanceof OperationFailureError
                && (cause.result.problem?.type.endsWith("/effort-unsupported") ?? false)
            ) {
                const fallbackEffort = this.#configuredEffort(spec, env);
                return await this.providerForPolicy(spec, fallbackEffort, workspaceId);
            }
            throw cause;
        }
    }

    #fallbackSpecsFor(
        sessionId: number | undefined,
        primarySpec: ProviderSpec,
        env: NodeJS.ProcessEnv,
    ): readonly ProviderSpec[] {
        const matchesPrimary = (candidate: ProviderSpec): boolean =>
            candidate.provider === primarySpec.provider
            && candidate.model === primarySpec.model
            && (candidate.baseUrl ?? undefined) === (primarySpec.baseUrl ?? undefined);

        if (sessionId !== undefined) {
            const storedChain = this.#sessionRouteChains.get(sessionId);
            if (storedChain !== undefined && storedChain.length > 1 && matchesPrimary(storedChain[0])) {
                return storedChain.slice(1);
            }
        }
        if (primarySpec.alias !== undefined) {
            try {
                const declared = parseAliasesFromEnv(env).find((entry) => entry.alias === primarySpec.alias);
                if (declared !== undefined && candidatesOfSpec(declared).length > 1 && matchesPrimary(declared)) {
                    return candidatesOfSpec(declared).slice(1);
                }
            } catch {
                // Ignore transient environment parse errors while running an already-admitted loop.
            }
        }
        try {
            const activeChain = resolveActiveRouteChain(env);
            if (
                activeChain !== null
                && activeChain.length > 1
                && (activeChain[0].alias ?? undefined) === (primarySpec.alias ?? undefined)
                && matchesPrimary(activeChain[0])
            ) {
                return activeChain.slice(1);
            }
        } catch {
            // Ignore transient environment parse errors while running an already-admitted loop.
        }
        return [];
    }

    #configured<T>(read: () => T): T {
        try { return read(); }
        catch (cause) {
            if (!(cause instanceof ConfigurationError)) throw cause;
            throw new OperationFailureError(Results.configurationFailure(cause), { cause });
        }
    }

    #primaryLeafSpec(spec: ProviderSpec, env: NodeJS.ProcessEnv = process.env): ProviderSpec {
        const inline = candidatesOfSpec(spec);
        if (inline.length > 0 && inline[0] !== spec) return inline[0];
        if (spec.alias !== undefined) {
            try {
                const declared = parseAliasesFromEnv(env).find((entry) => entry.alias === spec.alias);
                if (
                    declared !== undefined
                    && declared.provider === spec.provider
                    && declared.model === spec.model
                    && (declared.baseUrl ?? undefined) === (spec.baseUrl ?? undefined)
                ) {
                    return candidatesOfSpec(declared)[0];
                }
            } catch {
                // Fall back to persisted spec when host alias environment is temporarily unreadable.
            }
        }
        return spec;
    }

    #configuredEffort(spec: ProviderSpec, env: NodeJS.ProcessEnv = process.env): Effort {
        const resolved = spec.candidates !== undefined ? spec : (() => {
            if (spec.alias !== undefined) {
                try {
                    const declared = parseAliasesFromEnv(env).find((entry) => entry.alias === spec.alias);
                    if (
                        declared !== undefined
                        && declared.provider === spec.provider
                        && declared.model === spec.model
                        && (declared.baseUrl ?? undefined) === (spec.baseUrl ?? undefined)
                    ) {
                        return declared;
                    }
                } catch {
                    // Use spec directly.
                }
            }
            return spec;
        })();
        try { return ProviderInstantiate.configuredEffort(resolved, env); }
        catch (cause) {
            const invalid = new ConfigurationError("PLURNK_PROVIDERS_EFFORT", cause instanceof Error ? cause.message : String(cause), { cause });
            throw new OperationFailureError(Results.configurationFailure(invalid), { cause });
        }
    }

    // {§machine-processes} — provider inference is an exclusive capability of a
    // model session. The same assertion is used by early client admissions, the final
    // drain callback, and the model, reasoning, and spawn-model controls
    // ({§session-model-selection}), so recovery and internal callers cannot bypass it.
    async assertModelSession(workspaceId: number, sessionId: number): Promise<void> {
        const session = await this.#db.envelope_get_session_by_id.get<{
            workspace_id: number;
            origin: string;
        }>({ id: sessionId });
        if (session === undefined) {
            throw daemonFailure(
                "daemon:session",
                "session-not-found",
                404,
                `Session ${sessionId} does not exist.`,
                { sessionId },
            );
        }
        if (session.workspace_id !== workspaceId) {
            throw daemonFailure(
                "daemon:session",
                "workspace-mismatch",
                409,
                `Session ${sessionId} does not belong to workspace ${workspaceId}.`,
                {
                    sessionId,
                    workspaceId,
                    actualWorkspaceId: session.workspace_id,
                    retryable: false },
            );
        }
        if (session.origin !== "model") {
            throw daemonFailure(
                "daemon:session",
                "model-session-required",
                409,
                `Session ${sessionId} is not a model session.`,
                {
                    sessionId,
                    actualOrigin: session.origin,
                    recovery: "Select or create a model session.",
                    retryable: false },
            );
        }
    }

    // {§session-model-selection} — the loop's durable policy is resolved through model_routes
    // at each turn boundary; never re-resolved through the alias cascade (a changed alias
    // declaration must not rewrite history).
    async loopPolicy(loopId: number): Promise<LoopGenerationPolicy> {
        const row = await this.#db.drain_loop_generation_policy.get<SessionGenerationPolicyRow>({ loop_id: loopId });
        if (row === undefined) throw new Error(`loop ${loopId}: provider selection row is missing`);
        const providerSpec = await specForRoute(this.#db, row.model_route_id);
        if (providerSpec === null) {
            throw new Error(`loop ${loopId}: persisted provider selection is missing — refusing boot-default substitution`);
        }
        if (row.effort === null) {
            throw new Error(`loop ${loopId}: persisted effort is missing`);
        }
        return {
            providerSpec,
            childProviderSpec: await specForRoute(this.#db, row.child_model_route_id),
            effort: row.effort };
    }

    // The providers a claimed loop runs on, instantiated from its durable policy: the loop's own, any ordered
    // heterogeneous fallback candidates, and its child model (under its own configured default effort) or the same provider when inheriting.
    async providersForLoop(
        loopId: number,
        workspaceId?: number,
        sessionId?: number,
    ): Promise<{ provider: Provider; fallbackProviders: readonly Provider[]; childProvider: Provider }> {
        const policy = await this.loopPolicy(loopId);
        const env = await this.#workspaceEnv(workspaceId);
        const provider = await this.providerForPolicy(policy.providerSpec, policy.effort, workspaceId);
        const fallbackSpecs = this.#fallbackSpecsFor(sessionId, policy.providerSpec, env);
        const fallbackProviders = await Promise.all(
            fallbackSpecs.map((spec) => this.#fallbackProviderForPolicy(spec, policy.effort, env, workspaceId)),
        );
        const childProvider = policy.childProviderSpec === null
            ? provider
            : await this.providerForPolicy(
                policy.childProviderSpec,
                this.#configuredEffort(policy.childProviderSpec, env),
                workspaceId,
            );
        return { provider, fallbackProviders, childProvider };
    }

    // {§message-arrival} {§tokenomics}: read-only provider lookup for non-waking passive arrival
    // context-fit — never mutates stored session generation policy and returns null when modelless.
    async optionalProviderForPassiveFit(workspaceId: number, sessionId: number, loopId: number): Promise<Provider | null> {
        try {
            const loopRow = await this.#db.drain_loop_generation_policy.get<SessionGenerationPolicyRow>({ loop_id: loopId });
            if (loopRow?.model_route_id != null && loopRow.effort !== null) {
                const loopSpec = await specForRoute(this.#db, loopRow.model_route_id);
                if (loopSpec !== null) {
                    return await this.providerForPolicy(loopSpec, loopRow.effort, workspaceId);
                }
            }
            const session = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: sessionId });
            if (session?.model_route_id != null && session.effort !== null) {
                const sessionSpec = await specForRoute(this.#db, session.model_route_id);
                if (sessionSpec !== null) {
                    return await this.providerForPolicy(sessionSpec, session.effort, workspaceId);
                }
            }
            const env = await this.#workspaceEnv(workspaceId);
            const activeSpec = this.#configured(() => resolveActiveRoute(env));
            if (activeSpec === null) return null;
            return await this.providerForPolicy(activeSpec, this.#configuredEffort(activeSpec, env), workspaceId);
        } catch {
            return null;
        }
    }

    // {§session-model-selection} — project a session's durable model and child model override
    // for a client-interface get/set surface. Ownership is checked at this boundary.
    async readSessionModel(args: { workspaceId: number; sessionId: number }): Promise<{ model: ModelRoute | null; childModel: ModelRoute | null }> {
        const workspaceId = ClientInput.assertId("session.model.get", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.model.get", "sessionId", args.sessionId);
        await this.assertModelSession(workspaceId, sessionId);
        const row = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: sessionId });
        if (row === undefined) throw new Error(`session ${sessionId}: model route row missing`);
        const modelSpec = await specForRoute(this.#db, row.model_route_id);
        const childModelSpec = await specForRoute(this.#db, row.child_model_route_id);
        const childEnv = childModelSpec === null ? process.env : await this.#workspaceEnv(workspaceId);
        return {
            model: modelSpec === null ? null : projectModelRoute(modelSpec, row.effort, row.effort_source),
            childModel: childModelSpec === null ? null : projectModelRoute(childModelSpec, this.#configuredEffort(childModelSpec, childEnv), "default") };
    }

    // {§session-model-selection} — persist an explicit model selection onto the session
    // and return the resolved spec. An unresolvable selector fails loud here.
    async setSessionModel(args: { workspaceId: number; sessionId: number; selector: string; effort?: unknown }): Promise<ModelRoute> {
        const workspaceId = ClientInput.assertId("session.model.set", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.model.set", "sessionId", args.sessionId);
        await this.assertModelSession(workspaceId, sessionId);
        const selector = ClientInput.assertSelector("session.model.set", "selector", args.selector);
        let chosen: Effort | undefined;
        if (args.effort !== undefined) {
            try {
                chosen = Validator.assertEffort(args.effort);
            } catch (cause) {
                throw daemonFailure("daemon:input", "effort-invalid", 400,
                    cause instanceof Error ? cause.message : "The effort is invalid.", {
                        field: "effort",
                        recovery: `Select a valid effort: ${EFFORTS.join(", ")}.`,
                        retryable: false });
            }
        }
        const policy = await this.resolveSessionModel(sessionId, selector, chosen, workspaceId);
        if (policy === null) throw providerNotConfigured();
        return projectModelRoute(policy.providerSpec, policy.effort, policy.effortSource);
    }

    // {§session-model-selection} — the session's effort is durable and
    // provider-relative. A model-less session remains explicitly uninitialized.
    async readSessionEffort(args: {
        workspaceId: number;
        sessionId: number;
    }): Promise<{ effort: Effort | null; source: EffortSource; supportedEfforts: readonly Effort[] }> {
        const workspaceId = ClientInput.assertId("session.effort.get", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.effort.get", "sessionId", args.sessionId);
        await this.assertModelSession(workspaceId, sessionId);
        await this.resolveSessionModel(sessionId, undefined, undefined, workspaceId);
        const row = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: sessionId });
        if (row === undefined) throw new Error(`session ${sessionId}: generation policy row missing`);
        if (row.model_route_id === null) {
            if (row.effort !== null) {
                throw new Error(`session ${sessionId}: effort exists without a model route`);
            }
            return { effort: null, source: "default", supportedEfforts: [] };
        }
        if (row.effort === null) {
            throw new Error(`session ${sessionId}: durable model has no effort`);
        }
        return {
            effort: row.effort,
            source: row.effort_source,
            supportedEfforts: await this.supportedEfforts(row, workspaceId) };
    }

    // {§session-model-selection} — validate against the session model, then persist
    // atomically onto the session and any unfinished loops.
    async setSessionEffort(args: {
        workspaceId: number;
        sessionId: number;
        effort: unknown;
    }): Promise<{ effort: Effort; source: "explicit"; supportedEfforts: readonly Effort[] }> {
        const workspaceId = ClientInput.assertId("session.effort.set", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.effort.set", "sessionId", args.sessionId);
        let effort: Effort;
        try {
            effort = Validator.assertEffort(args.effort);
        } catch (cause) {
            throw daemonFailure(
                "daemon:input",
                "effort-invalid",
                400,
                cause instanceof Error ? cause.message : "The effort is invalid.",
                {
                    field: "effort",
                    recovery: `Select a valid effort: ${EFFORTS.join(", ")}.`,
                    retryable: false,
                },
            );
        }
        await this.assertModelSession(workspaceId, sessionId);
        return this.#withPolicyLock(sessionId, async () => {
            // A model-less session takes the default first; an existing pair is replaced, not re-validated, so an
            // effort its model no longer supports can be corrected ({§session-model-selection}).
            const current = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: sessionId });
            if (current?.model_route_id === null) await this.#resolveModelUnlocked(sessionId, undefined, undefined, workspaceId);
            const row = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: sessionId });
            if (row === undefined) throw new Error(`session ${sessionId}: generation policy row missing`);
            const spec = await specForRoute(this.#db, row.model_route_id);
            if (spec === null) {
                throw daemonFailure(
                    "daemon:provider",
                    "session-model-unset",
                    409,
                    `Session ${sessionId} has no model against which to validate an effort.`,
                    {
                        sessionId,
                        stage: "provider-selection",
                        recovery: "Select a model before selecting its effort.",
                        retryable: false },
                );
            }
            const supportedEfforts = await this.#persistPolicy(sessionId, {
                model_route_id: row.model_route_id,
                child_model_route_id: row.child_model_route_id,
                effort,
                effort_source: "explicit" }, { workspaceId });
            return { effort, source: "explicit" as const, supportedEfforts };
        });
    }

    // {§session-model-selection} — persist the session's child model override; a null
    // selector means inherit (clears the override).
    async setSessionChildModel(args: { workspaceId: number; sessionId: number; selector: string | null }): Promise<ModelRoute | null> {
        const workspaceId = ClientInput.assertId("session.child.set", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.child.set", "sessionId", args.sessionId);
        await this.assertModelSession(workspaceId, sessionId);
        const selector = ClientInput.assertChildSelector("session.child.set", args.selector);
        const spec = await this.resolveSessionChildModel(sessionId, selector, workspaceId);
        if (spec === null) return null;
        const env = await this.#workspaceEnv(workspaceId);
        return projectModelRoute(spec, this.#configuredEffort(spec, env), "default");
    }

    // {§operator-config-precedence} {§session-model-selection} Read persisted session-ring model overrides
    // without seeding defaults onto an uninitialized session.
    async readSessionConfigOverrides(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<{
        readonly modelSelector: string | null;
        readonly childSelector: string | null;
        readonly explicitEffort: Effort | null;
    }> {
        await this.assertModelSession(args.workspaceId, args.sessionId);
        const row = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: args.sessionId });
        if (row === undefined) throw new Error(`session ${args.sessionId}: generation policy row missing`);
        const [modelSpec, childSpec] = await Promise.all([
            specForRoute(this.#db, row.model_route_id),
            specForRoute(this.#db, row.child_model_route_id),
        ]);
        return {
            modelSelector: modelSpec === null ? null : (modelSpec.alias ?? `${modelSpec.provider}/${modelSpec.model}`),
            childSelector: childSpec === null ? null : (childSpec.alias ?? `${childSpec.provider}/${childSpec.model}`),
            explicitEffort: row.model_route_id !== null && row.effort_source === "explicit" ? row.effort : null,
        };
    }

    // {§operator-config-precedence} {§session-model-selection} Reset an explicit session effort override
    // back to the session model's configured outer default.
    async unsetSessionEffort(args: { readonly workspaceId: number; readonly sessionId: number }): Promise<boolean> {
        const workspaceId = ClientInput.assertId("session.config.unset", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.config.unset", "sessionId", args.sessionId);
        await this.assertModelSession(workspaceId, sessionId);
        return this.#withPolicyLock(sessionId, async () => {
            const row = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: sessionId });
            if (row === undefined || row.model_route_id === null || row.effort_source !== "explicit") {
                return false;
            }
            const spec = await specForRoute(this.#db, row.model_route_id);
            if (spec === null) throw new Error(`session ${sessionId}: model route is missing`);
            const env = await this.#workspaceEnv(workspaceId);
            const defaultEffort = this.#configuredEffort(spec, env);
            await this.#persistPolicy(sessionId, {
                model_route_id: row.model_route_id,
                child_model_route_id: row.child_model_route_id,
                effort: defaultEffort,
                effort_source: "default",
            }, { workspaceId });
            return true;
        });
    }

    // {§operator-config-precedence} {§session-model-selection} Clear a pinned session model override back to
    // the outer cascade (enforcing curation-budget fit when an outer route is configured).
    async unsetSessionModel(args: { readonly workspaceId: number; readonly sessionId: number }): Promise<boolean> {
        const workspaceId = ClientInput.assertId("session.config.unset", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.config.unset", "sessionId", args.sessionId);
        await this.assertModelSession(workspaceId, sessionId);
        return this.#withPolicyLock(sessionId, async () => {
            const row = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: sessionId });
            if (row === undefined || row.model_route_id === null) return false;
            const env = await this.#workspaceEnv(workspaceId);
            const outerSpec = this.#configured(() => resolveActiveRoute(env));
            const activeLoop = await this.#db.drain_passive_message_recipient.get<{ id: number }>({
                session_id: sessionId,
                loop_id: null,
            });
            if (outerSpec !== null) {
                const outerEffort = this.#configuredEffort(outerSpec, env);
                const outerRouteId = await routeForSpec(this.#db, outerSpec);
                if (outerRouteId === null) throw new Error("outer model route missing");
                await this.#assertContextFitsModel(sessionId, outerRouteId, outerEffort, workspaceId);
                if (activeLoop !== undefined) {
                    const nextEffort = row.effort_source === "explicit" && row.effort !== null ? row.effort : outerEffort;
                    const changed = row.model_route_id !== outerRouteId || row.effort !== nextEffort;
                    await this.#persistPolicy(sessionId, {
                        model_route_id: outerRouteId,
                        child_model_route_id: row.child_model_route_id,
                        effort: nextEffort,
                        effort_source: row.effort_source,
                    }, { workspaceId });
                    this.#sessionRouteChains.delete(sessionId);
                    return changed;
                }
                await this.#persistPolicy(sessionId, {
                    model_route_id: null,
                    child_model_route_id: row.child_model_route_id,
                    effort: null,
                    effort_source: "default",
                }, { workspaceId });
                this.#sessionRouteChains.delete(sessionId);
                return true;
            }
            if (activeLoop !== undefined) {
                throw daemonFailure(
                    "daemon:provider",
                    "session-loop-active",
                    409,
                    `Cannot unset PLURNK_MODEL on session ${sessionId} while a loop is active and no outer PLURNK_MODEL default is configured.`,
                    {
                        sessionId,
                        stage: "model-selection",
                        recovery: "Wait for or cancel the active loop, or configure an outer PLURNK_MODEL default first.",
                        retryable: false,
                    },
                );
            }
            await this.#persistPolicy(sessionId, {
                model_route_id: null,
                child_model_route_id: row.child_model_route_id,
                effort: null,
                effort_source: "default",
            }, { workspaceId });
            this.#sessionRouteChains.delete(sessionId);
            return true;
        });
    }

    #projectProvidersFromEnv(env: NodeJS.ProcessEnv): { readonly aliases: ApplicationProviderAlias[] } {
        const active = env.PLURNK_MODEL?.toLowerCase();
        let aliases;
        try { aliases = parseAliasesFromEnv(env); }
        catch (cause) {
            if (!(cause instanceof ConfigurationError)) throw cause;
            throw new OperationFailureError(Results.configurationFailure(cause), { cause });
        }
        return {
            aliases: aliases.map((a) => {
                const isActive = active === a.alias;
                // {§acp-status-descendants} — the route a session seeded from this alias gets: what it would read back.
                const effort = this.#configuredEffort(a, env);
                return {
                    ...projectModelRoute(a, effort, "default"), alias: a.alias, active: isActive,
                    inputCapacity: isActive && env === process.env && this.#provider !== null ? this.#provider.inputCapacity : null };
            }) };
    }

    listProviders(): { readonly aliases: ApplicationProviderAlias[] };
    listProviders(args?: { readonly workspaceId?: number }):
        | { readonly aliases: ApplicationProviderAlias[] }
        | Promise<{ readonly aliases: ApplicationProviderAlias[] }>;
    listProviders(args?: { readonly workspaceId?: number }):
        | { readonly aliases: ApplicationProviderAlias[] }
        | Promise<{ readonly aliases: ApplicationProviderAlias[] }> {
        if (args?.workspaceId === undefined) {
            return this.#projectProvidersFromEnv(process.env);
        }
        const checkedWsId = ClientInput.assertId("providers/list", "workspaceId", args.workspaceId);
        return (async () => {
            const wsRow = await this.#db.envelope_get_workspace.get<{ id: number }>({ id: checkedWsId });
            if (wsRow === undefined) {
                throw daemonFailure("daemon:workspace", "workspace-not-found", 404, `Workspace ${checkedWsId} does not exist.`, {
                    workspaceId: checkedWsId,
                });
            }
            const env = await this.#workspaceEnv(checkedWsId);
            return this.#projectProvidersFromEnv(env);
        })();
    }

    // {§session-model-selection} The catalog is a bounded, daemon-local projection.
    // It performs no provider I/O and never changes the session's selection.
    listModels(query: ModelCatalogQuery): ModelCatalogPage;
    listModels(query: ModelCatalogQuery, args?: { readonly workspaceId?: number }): ModelCatalogPage | Promise<ModelCatalogPage>;
    listModels(query: ModelCatalogQuery, args?: { readonly workspaceId?: number }): ModelCatalogPage | Promise<ModelCatalogPage> {
        const serviceOwnedKeys = this.#serviceOwnedKeys?.();
        const hostEnv = this.#hostEnv?.();
        if (args?.workspaceId === undefined) {
            return listModelCatalog(query, process.env, {
                ...(serviceOwnedKeys === undefined ? {} : { serviceOwnedKeys }),
                ...(hostEnv === undefined ? {} : { hostEnv }),
            });
        }
        const checkedWsId = ClientInput.assertId("models.list", "workspaceId", args.workspaceId);
        return (async () => {
            const wsRow = await this.#db.envelope_get_workspace.get<{ id: number }>({ id: checkedWsId });
            if (wsRow === undefined) {
                throw daemonFailure("daemon:workspace", "workspace-not-found", 404, `Workspace ${checkedWsId} does not exist.`, {
                    workspaceId: checkedWsId,
                });
            }
            const [env, wsOwned] = await Promise.all([
                this.#workspaceEnv(checkedWsId),
                this.#workspaceOwnedKeys?.(checkedWsId),
            ]);
            return listModelCatalog(query, env, {
                ...(serviceOwnedKeys === undefined ? {} : { serviceOwnedKeys }),
                ...(wsOwned === undefined ? {} : { workspaceOwnedKeys: wsOwned.keys, secretKeys: wsOwned.secretKeys }),
                ...(hostEnv === undefined ? {} : { hostEnv }),
            });
        })();
    }

    // {§persona-discovery} {§session-model-selection} Apply a bound persona's optional default model and effort
    // without overwriting an already-selected model or an explicitly chosen effort.
    async applyPersonaGenerationDefaults(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly model?: string;
        readonly effort?: Effort;
    }): Promise<boolean> {
        if (args.model === undefined && args.effort === undefined) return false;
        await this.assertModelSession(args.workspaceId, args.sessionId);
        return this.#withPolicyLock(args.sessionId, async () => {
            const stored = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: args.sessionId });
            if (stored === undefined) return false;
            const env = await this.#workspaceEnv(args.workspaceId);
            if (stored.model_route_id === null && args.model !== undefined) {
                const selector = ClientInput.assertSelector("session.persona.set", "model", args.model);
                const spec = this.#resolveLoopProvider(selector, env);
                if (spec !== null) {
                    const baseEffort = this.#configuredEffort(spec, env);
                    const provider = await this.providerForPolicy(spec, baseEffort, args.workspaceId);
                    const effort =
                        args.effort !== undefined &&
                        (provider.supportedEfforts.length === 0 || provider.supportedEfforts.includes(args.effort))
                            ? args.effort
                            : baseEffort;
                    const nextRouteId = await routeForSpec(this.#db, spec);
                    await this.#persistPolicy(args.sessionId, {
                        model_route_id: nextRouteId,
                        child_model_route_id: stored.child_model_route_id,
                        effort,
                        effort_source: "default",
                    }, { workspaceId: args.workspaceId });
                    return stored.model_route_id !== nextRouteId || stored.effort !== effort || stored.effort_source !== "default";
                }
            }
            if (args.effort !== undefined && stored.effort_source !== "explicit") {
                let announced = false;
                if (stored.model_route_id === null) {
                    const resolved = await this.#resolveModelUnlocked(args.sessionId, undefined, undefined, args.workspaceId);
                    if (resolved !== null) announced = true;
                }
                const row = await this.#db.session_generation_policy_read.get<SessionGenerationPolicyRow>({ id: args.sessionId });
                if (row !== undefined && row.model_route_id !== null && row.effort_source !== "explicit") {
                    const supported = await this.supportedEfforts(row, args.workspaceId);
                    if (supported.length === 0 || supported.includes(args.effort)) {
                        const willChange = row.effort !== args.effort || row.effort_source !== "default";
                        if (willChange) {
                            await this.#persistPolicy(args.sessionId, {
                                model_route_id: row.model_route_id,
                                child_model_route_id: row.child_model_route_id,
                                effort: args.effort,
                                effort_source: "default",
                            }, { workspaceId: args.workspaceId });
                            announced = true;
                        }
                    }
                }
                return announced;
            }
            return false;
        });
    }

    // {§session-model-selection} Resolve and validate the generation policy for a newly created WORK/FORK session
    // before minting or persisting onto the child session.
    async resolveSpawnGenerationPolicy(args: {
        readonly workspaceId?: number;
        readonly sourceLoopId: number;
        readonly spawn: boolean;
        readonly override?: SpawnGenerationOverride;
    }): Promise<{ providerSpec: ProviderSpec; effort: Effort; effortSource: EffortSource }> {
        const env = await this.#workspaceEnv(args.workspaceId);
        let providerSpec: ProviderSpec;
        let inheritsParentModel = false;
        let parentEffort: Effort | undefined;
        if (args.override?.model !== undefined) {
            const selector = ClientInput.assertSelector("session.spawn", "model", args.override.model);
            const spec = this.#resolveLoopProvider(selector, env);
            if (spec === null) throw providerNotConfigured();
            providerSpec = spec;
        } else if (args.spawn) {
            const parentPolicy = await this.loopPolicy(args.sourceLoopId);
            providerSpec = parentPolicy.childProviderSpec ?? parentPolicy.providerSpec;
            inheritsParentModel = parentPolicy.childProviderSpec === null;
            parentEffort = parentPolicy.effort;
        } else {
            const spec = this.#configured(() => resolveActiveRoute(env));
            if (spec === null) throw providerNotConfigured();
            providerSpec = spec;
        }

        if (args.override?.explicitEffort !== undefined) {
            await this.providerForPolicy(providerSpec, args.override.explicitEffort, args.workspaceId);
            return {
                providerSpec,
                effort: args.override.explicitEffort,
                effortSource: "explicit",
            };
        }

        const baseEffort = inheritsParentModel && parentEffort !== undefined
            ? parentEffort
            : this.#configuredEffort(providerSpec, env);
        const provider = await this.providerForPolicy(providerSpec, baseEffort, args.workspaceId);
        if (
            args.override?.personaEffort !== undefined &&
            (provider.supportedEfforts.length === 0 || provider.supportedEfforts.includes(args.override.personaEffort))
        ) {
            await this.providerForPolicy(providerSpec, args.override.personaEffort, args.workspaceId);
            return {
                providerSpec,
                effort: args.override.personaEffort,
                effortSource: "default",
            };
        }
        return {
            providerSpec,
            effort: baseEffort,
            effortSource: "default",
        };
    }
}
