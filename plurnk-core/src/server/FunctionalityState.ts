import { isDeepStrictEqual } from "node:util";
import {
    Validator,
    isRecord,
    type FunctionalityAdmission,
    type FunctionalityCaller,
    type FunctionalityDefinitionState,
    type FunctionalityIdentity,
    type FunctionalityOrigin,
    type FunctionalityOutcome,
    type FunctionalityPrepared,
    type FunctionalityPreparedDefinition,
    type FunctionalityProvenance,
    type FunctionalityScope,
} from "@plurnk/plurnk-contracts";
import type { RuntimeRegistration } from "@plurnk/plurnk-execs";
import type { HostFunctionalityAdapter } from "./ModuleHost.ts";
import type { FunctionalityVerb } from "../teaching/FunctionalityManager.ts";
import type { FunctionalityInvocation } from "./Functionality.ts";
import Results, { OperationFailureError } from "../sql/results.ts";

type FunctionalityDisabledBy = NonNullable<FunctionalityDefinitionState["disabledBy"]>;
type PersistedDisabledBy = "client" | "model";

interface DefinitionRecord {
    readonly origin: FunctionalityOrigin;
    readonly definition?: object;
    readonly enabled: boolean;
    readonly posture?: "opt-in";
    readonly disabledBy?: PersistedDisabledBy;
    // {§functionality-coordinator} — the Session a copied entry came from at this Session's creation. Written
    // by the copy, never by a verb: a mutation makes the entry the Session's own and drops it.
    readonly inherited?: string;
}

// {§functionality-coordinator} — one durable value per family in `service_module_state`,
// per (workspace, family) in `workspace_module_state`, or per (session, family) in
// `session_module_state` for a session-scoped family ({§functionality-coordinator}). Lower-tier
// aliases persist only enabledness; locally-owned aliases persist the exact definition.
// Sessions reference workspace state without copying it.
export interface FamilyState {
    readonly version: 1;
    readonly definitions: Readonly<Record<string, DefinitionRecord>>;
}

export interface EffectiveDefinition {
    readonly alias: string;
    readonly origin: FunctionalityOrigin;
    readonly definition: object;
    readonly enabled: boolean;
    readonly posture?: "opt-in";
    readonly disabledBy?: FunctionalityDisabledBy;
    readonly inherited?: string;
    readonly provenance?: FunctionalityProvenance;
    readonly context?: object;
}

// What one mutation decided: the next state, the aliases it concerned (one, or every definition an
// addressing family's add admitted), its committed status, and the admissions preparation receives.
export interface Transition {
    readonly definitions: Record<string, DefinitionRecord>;
    readonly aliases: readonly string[];
    readonly status: 200 | 201;
    readonly removed: boolean;
    readonly admissions: readonly FunctionalityAdmission[];
}

export const STATE_VERSION = 1;
const ALIAS = /^[a-z][a-z0-9-]*$/u;
// A family may declare its own alias grammar ({§functionality-adapter}); the coordinator enforces it
// wherever an alias enters: admission, the service projection, and persisted state.
const SCOPE_ORDER: readonly FunctionalityScope[] = ["service", "workspace", "session"];
const aliasPattern = (adapter: HostFunctionalityAdapter): RegExp => adapter.aliasPattern ?? ALIAS;
export const allScopesOf = (adapter: HostFunctionalityAdapter): readonly FunctionalityScope[] => adapter.scopes ?? ["workspace"];
export const selectionScopesOf = (adapter: HostFunctionalityAdapter): readonly ("session")[] => adapter.selectionScopes ?? [];
export const supportsServiceScope = (adapter: HostFunctionalityAdapter): boolean => allScopesOf(adapter).includes("service");
export const canonicalScopesOf = (adapter: HostFunctionalityAdapter): readonly FunctionalityScope[] => {
    const declared = new Set<FunctionalityScope>([...allScopesOf(adapter), ...selectionScopesOf(adapter)]);
    return SCOPE_ORDER.filter((scope) => declared.has(scope));
};
export const scopesOf = (adapter: HostFunctionalityAdapter): readonly ("workspace" | "session")[] =>
    allScopesOf(adapter).filter((scope): scope is "workspace" | "session" => scope !== "service");
const EMPTY_STATE: FamilyState = Object.freeze({ version: STATE_VERSION, definitions: Object.freeze({}) });

export const failure = (
    family: string,
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
): OperationFailureError => new OperationFailureError(
    Results.failure("functionality", code, status, detail, {}, { family, ...extensions }),
);

export interface FamilyStateLoaders {
    readonly loadServiceState: () => Promise<FamilyState>;
    readonly loadWorkspaceState: (workspaceId: number) => Promise<FamilyState>;
}

const isOrigin = (value: unknown): value is FunctionalityOrigin =>
    value === "host" || value === "service" || value === "workspace" || value === "session";

const isAllowedOrigin = (adapter: HostFunctionalityAdapter, origin: FunctionalityOrigin, scope: FunctionalityScope): boolean => {
    if (origin === scope || origin === "host") return true;
    if (origin === "service") return supportsServiceScope(adapter) && (scope === "workspace" || scope === "session");
    if (origin === "workspace") {
        return scope === "session" && (scopesOf(adapter).includes("workspace") || selectionScopesOf(adapter).includes("session"));
    }
    return false;
};

const promoteOuterDisabledBy = (
    disabledBy: FunctionalityDisabledBy | undefined,
    lowerScope: "host" | "service" | "workspace",
): "host" | "service" | "workspace" => {
    if (disabledBy === "host" || disabledBy === "service" || disabledBy === "workspace") {
        return disabledBy;
    }
    return lowerScope;
};

const toHostDefinitions = (
    entries: ReadonlyArray<{
        readonly alias: string;
        readonly definition: object;
        readonly enabled: boolean;
        readonly posture?: "active" | "opt-in" | "disabled";
        readonly origin?: FunctionalityOrigin;
        readonly provenance?: FunctionalityProvenance;
        readonly context?: object;
    }>,
): EffectiveDefinition[] =>
    entries.map(({ posture, ...entry }) => ({
        ...entry,
        origin: entry.origin ?? ("host" as const),
        ...(entry.enabled
            ? {}
            : posture === "opt-in"
              ? { posture: "opt-in" as const }
              : { disabledBy: "host" as const }),
    }));

const isDisabledLock = (
    disabledBy: FunctionalityDisabledBy | undefined,
    caller: FunctionalityCaller,
): disabledBy is Exclude<FunctionalityDisabledBy, "model" | "persona"> => {
    if (disabledBy === undefined || disabledBy === "model" || disabledBy === "persona") return false;
    if (disabledBy === "client") return caller === "operation";
    return true;
};

export const assertNotDisabledAbove = (
    family: string,
    alias: string,
    current: EffectiveDefinition | undefined,
    here: string,
    caller: FunctionalityCaller,
): void => {
    if (current === undefined || current.enabled || current.posture === "opt-in" || current.disabledBy === "persona") return;
    const disabledBy = current.disabledBy ?? "client";
    if (!isDisabledLock(disabledBy, caller)) return;
    const detail =
        disabledBy === "host"
            ? `'${alias}' is disabled by host configuration and cannot be modified in ${here}.`
            : disabledBy === "service"
              ? `'${alias}' is disabled at service scope and cannot be modified in ${here}.`
              : disabledBy === "workspace"
                ? `'${alias}' is disabled at workspace scope and cannot be modified in ${here}.`
                : `'${alias}' is disabled by client policy in ${here}.`;
    throw failure(family, "alias-disabled", 403, detail, {
        alias,
        disabledBy,
        retryable: false,
    });
};

export default class FunctionalityState {
    // The origin a definition carries when this family owns it locally. Host definitions
    // always come from the adapter's own `available()`; everything else belongs to service,
    // workspace, or session state.
    static localOrigin(identity: FunctionalityIdentity): FunctionalityScope {
        return identity.scope ?? "workspace";
    }

    static parseState(adapter: HostFunctionalityAdapter, raw: unknown, where: string, scope: FunctionalityScope): FamilyState {
        if (raw === null) return EMPTY_STATE;
        if (!isRecord(raw) || raw.version !== STATE_VERSION || !isRecord(raw.definitions)) {
            throw new Error(`Functionality state for ${adapter.family} in ${where} is not a version ${STATE_VERSION} record.`);
        }
        const definitions: Record<string, DefinitionRecord> = {};
        for (const [alias, value] of Object.entries(raw.definitions)) {
            if (!aliasPattern(adapter).test(alias) || !isRecord(value)) throw new Error(`Functionality state for ${adapter.family} has an invalid alias '${alias}'.`);
            const { origin, enabled, definition, inherited, disabledBy, posture } = value;
            if (!isOrigin(origin) || typeof enabled !== "boolean") {
                throw new Error(`Functionality state for ${adapter.family} alias '${alias}' is malformed.`);
            }
            if (disabledBy !== undefined && (enabled || (disabledBy !== "client" && disabledBy !== "model"))) {
                throw new Error(`Functionality state for ${adapter.family} alias '${alias}' carries an invalid disabledBy.`);
            }
            if (posture !== undefined && (enabled || posture !== "opt-in" || disabledBy !== undefined || scope === "session")) {
                throw new Error(`Functionality state for ${adapter.family} alias '${alias}' carries an invalid posture.`);
            }
            if (!isAllowedOrigin(adapter, origin, scope)) {
                throw new Error(`Functionality state for ${adapter.family} alias '${alias}' has an invalid origin for ${scope} scope.`);
            }
            if (inherited !== undefined && (typeof inherited !== "string" || inherited.length === 0 || scope !== "session")) {
                throw new Error(`Functionality state for ${adapter.family} alias '${alias}' carries an invalid inheritance.`);
            }
            const provenance = inherited === undefined ? {} : { inherited };
            const persistedPosture = !enabled && posture === "opt-in" ? { posture: "opt-in" as const } : {};
            const persistedDisabledBy = !enabled && posture === undefined && disabledBy === "model" ? { disabledBy: "model" as const } : {};
            if (origin === scope) {
                const result = Validator.validateJsonSchemaInstance(adapter.definitionSchema, definition);
                if (!result.valid || !isRecord(definition)) throw new Error(`Functionality state for ${adapter.family} alias '${alias}' holds an invalid definition.`);
                definitions[alias] = { origin, enabled, ...persistedPosture, ...persistedDisabledBy, definition, ...provenance };
            } else {
                if (definition !== undefined) throw new Error(`Functionality state for ${adapter.family} alias '${alias}' persists a lower-layer definition.`);
                definitions[alias] = { origin, enabled, ...persistedPosture, ...persistedDisabledBy, ...provenance };
            }
        }
        return { version: STATE_VERSION, definitions };
    }

    static persisted(state: FamilyState): FamilyState | null {
        return Object.keys(state.definitions).length === 0 ? null : state;
    }

    static #overlay(
        adapter: HostFunctionalityAdapter,
        lower: readonly EffectiveDefinition[],
        state: FamilyState,
        local: FunctionalityScope,
        lowerScope: "host" | "service" | "workspace",
    ): Map<string, EffectiveDefinition> {
        const effective = new Map<string, EffectiveDefinition>();
        for (const base of lower) {
            if (!aliasPattern(adapter).test(base.alias)) throw new Error(`${adapter.family} ${base.origin} alias '${base.alias}' must match ${aliasPattern(adapter)}.`);
            if (!base.enabled && base.posture !== "opt-in") {
                effective.set(base.alias, {
                    alias: base.alias,
                    origin: base.origin,
                    definition: base.definition,
                    enabled: false,
                    disabledBy: promoteOuterDisabledBy(base.disabledBy, lowerScope),
                    ...(base.provenance === undefined ? {} : { provenance: base.provenance }),
                    ...(base.context === undefined ? {} : { context: base.context }),
                });
                continue;
            }
            const record = state.definitions[base.alias];
            const overlay = record !== undefined && record.origin !== local ? record : undefined;
            const enabled = overlay === undefined ? base.enabled : overlay.enabled;
            const posture = !enabled && (overlay === undefined ? base.posture === "opt-in" : overlay.posture === "opt-in")
                ? ("opt-in" as const)
                : undefined;
            const disabledBy: FunctionalityDisabledBy | undefined = enabled || posture === "opt-in"
                ? undefined
                : (overlay?.disabledBy ?? "client");
            const inherited = overlay?.inherited === undefined ? {} : { inherited: overlay.inherited };
            effective.set(base.alias, {
                alias: base.alias,
                origin: base.origin,
                definition: base.definition,
                enabled,
                ...(posture === undefined ? {} : { posture }),
                ...(disabledBy === undefined ? {} : { disabledBy }),
                ...inherited,
                ...(base.provenance === undefined ? {} : { provenance: base.provenance }),
                ...(base.context === undefined ? {} : { context: base.context }),
            });
        }
        for (const [alias, record] of Object.entries(state.definitions)) {
            if (record.origin !== local) continue;
            const lowerEntry = effective.get(alias);
            if (lowerEntry !== undefined && !lowerEntry.enabled && lowerEntry.posture !== "opt-in") continue;
            const inherited = record.inherited === undefined ? {} : { inherited: record.inherited };
            const posture = !record.enabled && record.posture === "opt-in" ? ("opt-in" as const) : undefined;
            const disabledBy: FunctionalityDisabledBy | undefined = record.enabled || posture === "opt-in"
                ? undefined
                : (record.disabledBy ?? "client");
            effective.set(alias, {
                alias,
                origin: local,
                definition: record.definition!,
                enabled: record.enabled,
                ...(posture === undefined ? {} : { posture }),
                ...(disabledBy === undefined ? {} : { disabledBy }),
                ...inherited,
            });
        }
        return new Map([...effective].toSorted(([left], [right]) => left.localeCompare(right)));
    }

    static async effective(
        adapter: HostFunctionalityAdapter,
        identity: FunctionalityIdentity,
        state: FamilyState,
        loaders: FamilyStateLoaders,
    ): Promise<Map<string, EffectiveDefinition>> {
        if (identity.scope === "service") {
            const host = toHostDefinitions(await adapter.available({ scope: "service" }));
            return FunctionalityState.#overlay(adapter, host, state, "service", "host");
        }
        const workspaceId = identity.workspaceId;
        const local = FunctionalityState.localOrigin(identity);
        if (local === "workspace") {
            const host = toHostDefinitions(await adapter.available({ workspaceId, scope: "workspace" }));
            if (!supportsServiceScope(adapter)) {
                return FunctionalityState.#overlay(adapter, host, state, "workspace", "host");
            }
            const serviceState = await loaders.loadServiceState();
            const serviceEffective = FunctionalityState.#overlay(adapter, host, serviceState, "service", "host");
            return FunctionalityState.#overlay(adapter, [...serviceEffective.values()], state, "workspace", "service");
        }
        const inheritsWorkspace = scopesOf(adapter).includes("workspace");
        if (inheritsWorkspace) {
            const lower = [...(await FunctionalityState.effective(
                adapter,
                { workspaceId, scope: "workspace" },
                await loaders.loadWorkspaceState(workspaceId),
                loaders,
            )).values()];
            return FunctionalityState.#overlay(adapter, lower, state, "session", "workspace");
        }
        if (supportsServiceScope(adapter)) {
            const lower = [...FunctionalityState.#overlay(
                adapter,
                toHostDefinitions(await adapter.available(identity)),
                await loaders.loadServiceState(),
                "service",
                "host",
            ).values()];
            return FunctionalityState.#overlay(adapter, lower, state, "session", "service");
        }
        return FunctionalityState.#overlay(
            adapter,
            toHostDefinitions(await adapter.available(identity)),
            state,
            "session",
            "host",
        );
    }

    // {§functionality-coordinator} {§persona-discovery} — evaluate per-session selection over
    // workspace effective definitions, optional bound persona tokens (`*`, `<alias>`, `!<alias>`),
    // and explicit `session_module_state` overrides (`host -> service -> workspace -> persona -> session`).
    static evaluateSessionSelection(
        workspaceEffective: ReadonlyMap<string, EffectiveDefinition>,
        personaTokens: readonly string[] | undefined,
        sessionState: FamilyState,
        family?: string,
    ): Map<string, EffectiveDefinition> {
        const exclusions = personaTokens === undefined
            ? null
            : new Set(personaTokens.filter((token) => token.startsWith("!")).map((token) => token.slice(1)));
        const positives = personaTokens === undefined
            ? null
            : new Set(personaTokens.filter((token) => !token.startsWith("!")));
        const hasWildcard = positives?.has("*") ?? false;

        const out = new Map<string, EffectiveDefinition>();
        for (const [alias, base] of workspaceEffective) {
            const common = {
                alias,
                definition: base.definition,
                ...(base.provenance === undefined ? {} : { provenance: base.provenance }),
                ...(base.context === undefined ? {} : { context: base.context }),
            };
            if (!base.enabled && base.posture !== "opt-in") {
                out.set(alias, {
                    ...common,
                    origin: base.origin,
                    enabled: false,
                    disabledBy: promoteOuterDisabledBy(base.disabledBy, "workspace"),
                });
                continue;
            }
            let baseEnabled = base.enabled;
            let basePosture: "opt-in" | undefined = !base.enabled && base.posture === "opt-in" ? "opt-in" : undefined;
            let baseDisabledBy: FunctionalityDisabledBy | undefined;
            const retainBuiltinPlurnk = family === "skills" && alias === "plurnk" && base.enabled;
            if (exclusions !== null && positives !== null && !retainBuiltinPlurnk) {
                if (exclusions.has(alias)) {
                    baseEnabled = false;
                    basePosture = undefined;
                    baseDisabledBy = "persona";
                } else if (hasWildcard || positives.has(alias)) {
                    baseEnabled = true;
                    basePosture = undefined;
                    baseDisabledBy = undefined;
                } else {
                    baseEnabled = false;
                    basePosture = undefined;
                    baseDisabledBy = "persona";
                }
            }
            const override = sessionState.definitions[alias];
            if (override === undefined) {
                out.set(alias, {
                    ...common,
                    origin: base.origin,
                    enabled: baseEnabled,
                    ...(basePosture === undefined ? {} : { posture: basePosture }),
                    ...(baseDisabledBy === undefined ? {} : { disabledBy: baseDisabledBy }),
                });
                continue;
            }
            const inherited = override.inherited === undefined ? {} : { inherited: override.inherited };
            if (override.enabled) {
                out.set(alias, {
                    ...common,
                    origin: "session",
                    enabled: true,
                    ...inherited,
                });
            } else {
                out.set(alias, {
                    ...common,
                    origin: "session",
                    enabled: false,
                    disabledBy: override.disabledBy ?? "client",
                    ...inherited,
                });
            }
        }
        return out;
    }

    static projection(
        definition: EffectiveDefinition,
        outcome: FunctionalityOutcome | { readonly state: "dormant"; readonly detail?: object } | undefined,
    ): FunctionalityDefinitionState {
        const base = {
            alias: definition.alias, origin: definition.origin, definition: definition.definition,
            ...(definition.inherited === undefined ? {} : { inherited: definition.inherited }),
            ...(definition.provenance === undefined ? {} : { provenance: definition.provenance }),
        };
        if (!definition.enabled) {
            return definition.posture === "opt-in"
                ? { ...base, state: "disabled", posture: "opt-in" }
                : { ...base, state: "disabled", disabledBy: definition.disabledBy ?? "client" };
        }
        if (outcome === undefined) throw new Error(`enabled ${definition.alias} has no preparation outcome`);
        switch (outcome.state) {
            case "dormant": return { ...base, state: "dormant", ...(outcome.detail === undefined ? {} : { detail: outcome.detail }) };
            case "active": return { ...base, state: "active", ...(outcome.detail === undefined ? {} : { detail: outcome.detail }) };
            case "unavailable": return { ...base, state: "unavailable", problem: outcome.problem };
            case "authorization-required": return { ...base, state: "authorization-required", authorization: outcome.authorization };
        }
    }

    // The alias a select verb names: the input's `alias`, or what an addressing family reads from its
    // own select input ({§functionality-replacement}).
    static selected(adapter: HostFunctionalityAdapter, input: Record<string, unknown>): string {
        if (adapter.addressing !== undefined) return adapter.addressing.alias(input);
        if (typeof input.alias !== "string") throw new TypeError(`A ${adapter.family} select names its alias.`);
        return input.alias;
    }

    // The verb semantics, one implementation for every family ({§functionality-coordinator}): the next
    // state, the aliases it concerns, and how the mutation reports. Only publication differs by scope.
    static async transition(
        adapter: HostFunctionalityAdapter,
        verb: FunctionalityVerb,
        input: Record<string, unknown>,
        identity: FunctionalityIdentity,
        caller: FunctionalityCaller,
        state: FamilyState,
        effective: ReadonlyMap<string, EffectiveDefinition>,
    ): Promise<Transition> {
        const local = FunctionalityState.localOrigin(identity);
        const here = local === "service" ? "this service" : local === "session" ? "this session" : "this workspace";
        const effectiveCaller: FunctionalityCaller =
            caller === "action" || identity.writer === "client" || identity.writer === "_plurnk"
                ? "action"
                : "operation";
        const definitions: Record<string, DefinitionRecord> = { ...state.definitions };
        const aliases: string[] = [];
        let status: 200 | 201 = 200;
        let removed = false;
        let admissions: FunctionalityAdmission[] = [];
        switch (verb) {
            case "add":
            case "replace": {
                if (adapter.addressing === undefined && typeof input.alias === "string") {
                    assertNotDisabledAbove(adapter.family, input.alias, effective.get(input.alias), here, effectiveCaller);
                }
                const requestedPosture = input.posture === "active" || input.posture === "opt-in" ? input.posture : undefined;
                const { posture: _posture, ...admitInput } = input;
                const admitted = await adapter.admit(admitInput, identity, effectiveCaller);
                const listed: FunctionalityAdmission[] = [];
                admissions = listed.concat(admitted);
                // {§functionality-replacement} — an alias family admits exactly one definition; an addressing
                // family's add admits each the body names, and all of them or none.
                if (adapter.addressing === undefined ? admissions.length !== 1 : admissions.length === 0) {
                    throw new Error(`${adapter.family} admitted ${admissions.length} definitions for one ${verb}.`);
                }
                for (const admission of admissions) {
                    const { alias } = admission;
                    if (!aliasPattern(adapter).test(alias)) throw failure(adapter.family, "alias-invalid", 400, `Alias '${alias}' must match ${aliasPattern(adapter)}.`, { alias, retryable: false });
                    if (aliases.includes(alias)) throw new Error(`${adapter.family} admitted '${alias}' twice in one ${verb}.`);
                    const current = effective.get(alias);
                    assertNotDisabledAbove(adapter.family, alias, current, here, effectiveCaller);
                    if (effectiveCaller === "operation" && adapter.assertOperationAllowed !== undefined) {
                        await adapter.assertOperationAllowed(verb, alias, current, identity);
                    }
                    if ((effectiveCaller === "action" || identity.isAdmin === false) && adapter.assertActionAllowed !== undefined) {
                        await adapter.assertActionAllowed(verb, alias, current, identity, admission.definition);
                    }
                    const persistedAtLocal = state.definitions[alias]?.origin === local;
                    const sameDefinition = isDeepStrictEqual(current?.definition, admission.definition);
                    if (verb === "add" && persistedAtLocal && !sameDefinition) {
                        throw failure(adapter.family, "alias-exists", 409, `'${alias}' already has a different ${local} definition.`, {
                            alias,
                            recovery: adapter.addressing === undefined ? "Use replace with the complete definition to change it." : "Remove it, then add it again.",
                            retryable: false,
                        });
                    }
                    const nextEnabled = requestedPosture === "opt-in"
                        ? false
                        : requestedPosture === "active"
                          ? true
                          : verb === "replace" || caller === "operation"
                            ? (current?.enabled ?? true)
                            : true;
                    const preserveOptIn = !nextEnabled && (requestedPosture === "opt-in" || (requestedPosture === undefined && current?.posture === "opt-in"));
                    const nextPosture = preserveOptIn ? { posture: "opt-in" as const } : {};
                    const nextDisabledBy = !nextEnabled && !preserveOptIn && effectiveCaller === "operation" ? { disabledBy: "model" as const } : {};
                    definitions[alias] = { origin: local, definition: admission.definition, enabled: nextEnabled, ...nextPosture, ...nextDisabledBy };
                    if (!persistedAtLocal) status = 201;
                    aliases.push(alias);
                }
                if (verb === "add" && adapter.coalescedOnAdd !== undefined) {
                    for (const retiredAlias of await adapter.coalescedOnAdd(aliases, definitions, identity)) {
                        if (!aliases.includes(retiredAlias) && definitions[retiredAlias]?.origin === local) {
                            delete definitions[retiredAlias];
                        }
                    }
                }
                break;
            }
            case "enable":
            case "disable": {
                const rawAlias = FunctionalityState.selected(adapter, input);
                const resolved = adapter.resolveSelection !== undefined
                    ? await adapter.resolveSelection(verb, rawAlias, identity, effective)
                    : [rawAlias];
                const alias = resolved[0] ?? rawAlias;
                const current = effective.get(alias);
                if (current === undefined) throw failure(adapter.family, "alias-unknown", 404, `'${alias}' is not available to ${here}.`, { alias, retryable: false });
                assertNotDisabledAbove(adapter.family, alias, current, here, effectiveCaller);
                if (effectiveCaller === "operation" && adapter.assertOperationAllowed !== undefined) {
                    await adapter.assertOperationAllowed(verb, alias, current, identity);
                }
                if ((effectiveCaller === "action" || identity.isAdmin === false) && adapter.assertActionAllowed !== undefined) {
                    await adapter.assertActionAllowed(verb, alias, current, identity);
                }
                const requestedPosture = verb === "disable" && (input.posture === "opt-in" || input.posture === "disabled")
                    ? input.posture
                    : undefined;
                const nextEnabled = verb === "enable";
                const isOptIn = !nextEnabled && requestedPosture === "opt-in";
                const nextPosture = isOptIn ? { posture: "opt-in" as const } : {};
                const nextDisabledBy = !nextEnabled && !isOptIn && effectiveCaller === "operation" ? { disabledBy: "model" as const } : {};
                definitions[alias] = current.origin === local
                    ? { origin: local, definition: current.definition, enabled: nextEnabled, ...nextPosture, ...nextDisabledBy }
                    : { origin: current.origin, enabled: nextEnabled, ...nextPosture, ...nextDisabledBy };
                aliases.push(alias);
                break;
            }
            case "remove": {
                const rawAlias = FunctionalityState.selected(adapter, input);
                const resolved = adapter.resolveSelection !== undefined
                    ? await adapter.resolveSelection("remove", rawAlias, identity, effective)
                    : [rawAlias];
                if (resolved.length === 0) {
                    throw failure(adapter.family, "alias-unknown", 404, `'${rawAlias}' is not available to ${here}.`, { alias: rawAlias, retryable: false });
                }
                for (const alias of resolved) {
                    const current = effective.get(alias);
                    if (current === undefined) {
                        // Subtree creation-record-only eviction (`source = 'create'`) settled by `forget`.
                        await adapter.forget?.({ alias, definition: {} }, identity);
                        removed = true;
                        aliases.push(alias);
                        continue;
                    }
                    assertNotDisabledAbove(adapter.family, alias, current, here, effectiveCaller);
                    if (effectiveCaller === "operation" && adapter.assertOperationAllowed !== undefined) {
                        await adapter.assertOperationAllowed(verb, alias, current, identity);
                    }
                    if ((effectiveCaller === "action" || identity.isAdmin === false) && adapter.assertActionAllowed !== undefined) {
                        await adapter.assertActionAllowed(verb, alias, current, identity);
                    }
                    if (current.origin === "host") throw failure(adapter.family, "alias-host-owned", 409, `'${alias}' is host-configured and cannot be removed in ${here}.`, { alias, retryable: false });
                    if (current.origin === "service" && local !== "service") throw failure(adapter.family, "alias-service-owned", 409, `'${alias}' is a service definition; remove it in service scope or disable it here.`, { alias, retryable: false });
                    if (current.origin !== local) throw failure(adapter.family, "alias-workspace-owned", 409, `'${alias}' is a workspace definition; remove it in workspace scope or disable it here.`, { alias, retryable: false });
                    await adapter.forget?.({ alias, definition: current.definition }, identity);
                    delete definitions[alias];
                    removed = true;
                    aliases.push(alias);
                }
                break;
            }
            default: throw new Error(`unreachable verb ${verb}`);
        }
        return { definitions, aliases, status, removed, admissions };
    }

    // {§functionality-replacement} — the receipt: the one alias a mutation concerned, or every
    // definition an addressing family's add admitted ({§functionality-replacement}).
    static mutationResult(
        adapter: HostFunctionalityAdapter,
        verb: FunctionalityVerb,
        { aliases, status, removed }: Transition,
        effectiveAfter: ReadonlyMap<string, EffectiveDefinition>,
        outcomes: ReadonlyMap<string, FunctionalityOutcome | { readonly state: "dormant" }>,
    ): FunctionalityInvocation {
        const projections = aliases.map((alias) => {
            const definition = effectiveAfter.get(alias);
            return definition === undefined ? undefined : FunctionalityState.projection(definition, outcomes.get(alias));
        });
        const authorization = projections.some((projection) => projection?.state === "authorization-required");
        const isRemoved = removed || projections.every((projection) => projection === undefined);
        const settledStatus = authorization ? 202 : isRemoved ? 200 : status;
        const body = Validator.assertFunctionalityMutationResult(adapter.addressing !== undefined && verb === "add"
            ? { status: settledStatus, family: adapter.family, definitions: projections.map((projection) => projection!) }
            : {
                status: settledStatus,
                family: adapter.family,
                alias: aliases[0],
                ...(projections[0] === undefined ? {} : { definition: projections[0] }),
                ...(isRemoved ? { removed: true } : {}),
            });
        return { status: body.status, body };
    }

    static sameDefinitions(left: ReadonlyMap<string, FunctionalityPreparedDefinition>, right: ReadonlyMap<string, FunctionalityPreparedDefinition>): boolean {
        if (left.size !== right.size) return false;
        for (const [alias, definition] of left) {
            if (!right.has(alias) || !isDeepStrictEqual(definition, right.get(alias))) return false;
        }
        return true;
    }

    static binding({ origin, definition, context }: EffectiveDefinition): FunctionalityPreparedDefinition {
        return { origin, definition, ...(context === undefined ? {} : { context }) };
    }

    static enabled(effective: ReadonlyMap<string, EffectiveDefinition>): Map<string, FunctionalityPreparedDefinition> {
        const enabled = new Map<string, FunctionalityPreparedDefinition>();
        for (const definition of effective.values()) {
            if (definition.enabled) enabled.set(definition.alias, structuredClone(FunctionalityState.binding(definition)));
        }
        return enabled;
    }

    static checkOutcomes(adapter: HostFunctionalityAdapter, enabled: ReadonlyMap<string, object>, prepared: FunctionalityPrepared<RuntimeRegistration>): void {
        for (const alias of enabled.keys()) {
            if (!prepared.outcomes.has(alias)) throw new Error(`${adapter.family} preparation reported no outcome for enabled alias '${alias}'.`);
        }
    }
}
