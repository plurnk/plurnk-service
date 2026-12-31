// {§functionality-coordinator} — the one owner of the workspace Functionality
// lifecycle above the family adapters (Agent Skills, MCP). It owns
// durable workspace state, lifecycle ordering, serialization, atomic
// publication, and both projections: workspace-scoped client actions and a
// generated runtime whose host verbs propose. An explicit
// client mutation and an accepted model proposal converge on `invoke`.
import { Validator, isRecord } from "@plurnk/plurnk-contracts";
import discoverySchema from "@plurnk/plurnk-contracts/schema/FunctionalityDiscoverQuery.json" with { type: "json" };
import listQuerySchema from "@plurnk/plurnk-contracts/schema/FunctionalityListQuery.json" with { type: "json" };
import { isDeepStrictEqual } from "node:util";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import ConfigurationDiagnostics from "./ConfigurationDiagnostics.ts";
import { DocFile } from "@plurnk/plurnk-execs";
import type {
    FunctionalityCandidate,
    FunctionalityDefinitionState,
    FunctionalityDiscoverInput,
    FunctionalityDiscoverPage,
    FunctionalityDiscoverQuery,
    FunctionalityDiscoverResult,
    FunctionalityListQuery,
    FunctionalityListResult,
    FunctionalityPreparationActivity,
    JsonSchema,
    Notice,
    FunctionalityAdmission,
    FunctionalityCaller,
    FunctionalityFamilyHandle,
    FunctionalityIdentity,
    FunctionalityOutcome,
    FunctionalityPreparation,
    FunctionalityPrepared,
    FunctionalityPreparedDefinition,
    FunctionalityScope,
    WorkspaceCapabilityIdentity,
    WorkspaceCapabilityGate
} from "@plurnk/plurnk-contracts";
import type { RuntimeRegistration } from "@plurnk/plurnk-execs";
import type { FunctionalityDiscovery, ModuleActionContext, ModuleActionRegistration } from "@plurnk/plurnk-modules";
import type {
    HostFunctionalityAdapter,
    WorkspaceCapabilityProvider,
    WorkspaceCapabilityReplacement,
    WorkspaceCapabilityPublication,
} from "./ModuleHost.ts";
import {
    FUNCTIONALITY_VERBS,
    type FunctionalityFamilyEntry,
    type FunctionalityVerb,
} from "../teaching/FunctionalityManager.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import FunctionalityState, {
    STATE_VERSION,
    allScopesOf,
    assertNotDisabledAbove,
    canonicalScopesOf,
    failure,
    scopesOf,
    selectionScopesOf,
    supportsServiceScope,
    type EffectiveDefinition,
    type FamilyState,
} from "./FunctionalityState.ts";

export interface FunctionalityHost {
    readonly signal: AbortSignal;
    registerModuleAction(registration: ModuleActionRegistration): void;
    invokeModuleAction?(
        name: string,
        params: Readonly<Record<string, unknown>>,
        context: ModuleActionContext,
    ): Promise<unknown>;
    resolveSessionAuthority?(
        workspaceId: number,
        sessionId: number,
    ): Promise<{
        readonly sessionName: string;
        readonly isAdmin: boolean;
        readonly scheduleAccess?: "none" | "read" | "write";
        readonly initiatedAt?: number;
    } | null>;
    registerWorkspaceCapabilityProvider(namespaceOwner: string, provider: WorkspaceCapabilityProvider): void;
    readWorkspaceModuleState(workspaceId: number, namespaceOwner: string): Promise<unknown>;
    replaceWorkspaceCapabilities(
        replacement: WorkspaceCapabilityReplacement,
        options?: WorkspaceCapabilityPublication,
    ): Promise<void>;
    readServiceModuleState?(namespaceOwner: string): Promise<unknown>;
    replaceServiceModuleState?(namespaceOwner: string, state: unknown): Promise<void>;
    activeWorkspaceIds?(): readonly number[];
    // {§functionality-coordinator} — a session-scoped family's durable value: the same shape, keyed by the
    // Session, replaced without runtimes and without workspace exclusivity.
    readSessionModuleState(sessionId: number, namespaceOwner: string): Promise<unknown>;
    replaceSessionModuleState(sessionId: number, namespaceOwner: string, state: unknown): Promise<void>;
    readSessionPersonaTokens?(
        workspaceId: number,
        sessionId: number,
        family: string,
    ): Promise<readonly string[] | undefined>;
    listWorkspaceDemandedOptInAliases?(
        workspaceId: number,
        family: string,
        namespaceOwner: string,
        workspaceOptInDefinitions: ReadonlyMap<string, EffectiveDefinition>,
    ): Promise<ReadonlySet<string>>;
    withWorkspaceGate<T>(workspaceId: number, namespaceOwner: string, gate: WorkspaceCapabilityGate, run: () => Promise<T>, signal?: AbortSignal): Promise<T>;
    atWorkspaceBoundary<T>(workspaceId: number, run: () => Promise<T>): Promise<T>;
    retainWorkspace(workspaceId: number): () => void;
    preparationChanged(workspaceId: number, preparation: readonly FunctionalityPreparationActivity[]): void;
    functionalityChanged?(workspaceId: number | null, sessionId: number | null, family: string): void;
    authorizationCompleted?(workspaceId: number, family: string, aliases: readonly string[]): Promise<void> | void;
}

// "action": an explicit client action under user authority — publishes now,
// rejects a failed preparation, 409 when the workspace is held. "operation": an
// ordered command inside a turn — publication yields that turn's shared lease.
// Replacement preserves the preceding publication
// on refusal for both callers ({§functionality-replacement}).
export type { FunctionalityCaller };

export interface FunctionalityInvocation {
    readonly status: number;
    readonly body: unknown;
}

export interface FunctionalityInvocationOptions {
    readonly onAuthorizationRequired?: (aliases: readonly string[]) => void;
}

export interface FunctionalityConfigurationFailure {
    readonly phase: "resolution" | "preparation";
    readonly error: ConfigurationError;
}

interface WorkspaceFamily {
    state: FamilyState;
    prepared: FunctionalityPrepared<RuntimeRegistration> | null;
    // The enabled definitions that publication prepared ({§functionality-inspection}).
    enabled: ReadonlyMap<string, FunctionalityPreparedDefinition>;
    configurationFailure: FunctionalityConfigurationFailure | null;
    documentBody: string;
}

type WorkspaceScopedIdentity = Exclude<FunctionalityIdentity, { readonly scope: "service" }>;

const FAMILY = /^[a-z][a-z0-9]*$/u;
// One object per verb result: every family action, in every daemon, shares its compiled validator.
const LIST_RESULT: JsonSchema = Object.freeze({ $ref: "https://schemas.plurnk.xyz/v0/FunctionalityListResult.json" });
const DISCOVER_RESULT: JsonSchema = Object.freeze({ $ref: "https://schemas.plurnk.xyz/v0/FunctionalityDiscoverResult.json" });
const MUTATION_RESULT: JsonSchema = Object.freeze({ $ref: "https://schemas.plurnk.xyz/v0/FunctionalityMutationResult.json" });
const ALIAS_INPUT: JsonSchema = Object.freeze({
    type: "object",
    additionalProperties: false,
    required: ["alias"],
    properties: { alias: { type: "string", minLength: 1 } },
});
const LIST_QUERY_INPUT: JsonSchema = Object.freeze({
    type: "object",
    additionalProperties: false,
    properties: listQuerySchema.properties,
});
// {§functionality-replacement} {§client-collection-browsing} — the shared definition of every
// filter/source input a family may serve, plus coordinator-owned cursor/limit pagination controls.
const DISCOVER_INPUTS: Readonly<Record<FunctionalityDiscoverInput, JsonSchema>> = {
    query: discoverySchema.properties.query,
    source: discoverySchema.properties.source,
    rule: discoverySchema.properties.rule,
    configuration: discoverySchema.properties.configuration,
};
const DISCOVER_PAGINATION_INPUTS: Readonly<Record<"cursor" | "limit", JsonSchema>> = {
    cursor: discoverySchema.properties.cursor,
    limit: discoverySchema.properties.limit,
};
const discoverInput = ({ inputs, required, emptyListsAll }: FunctionalityDiscovery): JsonSchema => {
    const properties = {
        ...Object.fromEntries(inputs.map((input) => [input, DISCOVER_INPUTS[input]])),
        ...DISCOVER_PAGINATION_INPUTS,
    };
    if (required !== undefined && required.length > 0) {
        return { type: "object", additionalProperties: false, properties, required: [...required] };
    }
    return {
        type: "object",
        additionalProperties: false,
        properties,
        ...(emptyListsAll === true ? {}
            : inputs.length === 1 ? { required: [...inputs] }
                : { anyOf: inputs.map((input) => ({ required: [input] })) }),
    };
};

const OFFSET_CURSOR = /^offset:(\d+)$/u;

const definitionHaystack = (item: FunctionalityDefinitionState): string => {
    const parts: string[] = [item.alias, item.origin, item.state];
    if (item.posture !== undefined) parts.push(item.posture);
    if (item.disabledBy !== undefined) parts.push(item.disabledBy);
    if (item.inherited !== undefined) parts.push(item.inherited);
    if (item.provenance !== undefined) {
        parts.push(item.provenance.kind, item.provenance.source);
        if (item.provenance.reference !== undefined) parts.push(item.provenance.reference);
    }
    if (item.problem !== undefined) {
        parts.push(item.problem.title, item.problem.detail);
    }
    if (isRecord(item.definition)) {
        for (const key of ["type", "command", "url", "source", "ref", "description", "title", "owner", "assignee", "model", "effort", "rule", "target", "prompt", "persona", "glob", "value"] as const) {
            const val = item.definition[key];
            if (typeof val === "string" && val.length > 0) parts.push(val);
        }
        if (Array.isArray(item.definition.run)) {
            for (const step of item.definition.run) {
                if (!isRecord(step)) continue;
                if (typeof step.server === "string") parts.push(step.server);
                if (typeof step.tool === "string") parts.push(step.tool);
                if (typeof step.aside === "string") parts.push(step.aside);
            }
        }
    }
    if (isRecord(item.detail)) {
        for (const key of ["description", "text", "rule", "status", "kind", "effect", "pattern", "path"] as const) {
            const val = item.detail[key];
            if (typeof val === "string" && val.length > 0) parts.push(val);
        }
        for (const listKey of ["tools", "files"] as const) {
            const list = item.detail[listKey];
            if (Array.isArray(list)) {
                for (const entry of list) {
                    if (typeof entry === "string") parts.push(entry);
                }
            }
        }
    }
    return parts.join("\n").toLowerCase();
};

const isDiscoverPage = (
    raw: readonly FunctionalityCandidate[] | FunctionalityDiscoverPage,
): raw is FunctionalityDiscoverPage => !Array.isArray(raw);

const usesExclusiveWorkspaceGate = (adapter: HostFunctionalityAdapter): boolean =>
    adapter.workspaceGate !== "none";

const filterAndPageList = (
    adapter: Pick<HostFunctionalityAdapter, "family" | "matchesListFilter">,
    projections: readonly FunctionalityDefinitionState[],
    query: FunctionalityListQuery & Readonly<Record<string, unknown>>,
): FunctionalityListResult => {
    const term = query.query?.trim().toLowerCase() ?? "";
    const filtered = projections.filter((item) => {
        if (query.state !== undefined && item.state !== query.state) return false;
        if (query.posture !== undefined && item.posture !== query.posture) return false;
        if (query.origin !== undefined && item.origin !== query.origin) return false;
        if (adapter.matchesListFilter !== undefined && !adapter.matchesListFilter(item, query)) return false;
        if (term.length > 0 && !definitionHaystack(item).includes(term)) return false;
        return true;
    });
    const total = filtered.length;
    const offset = query.offset ?? 0;
    const definitions = query.limit === undefined
        ? filtered.slice(offset)
        : filtered.slice(offset, offset + query.limit);
    const nextOffset = offset + definitions.length < total ? offset + definitions.length : undefined;
    return Validator.assertFunctionalityListResult({
        family: adapter.family,
        definitions,
        offset,
        total,
        ...(nextOffset !== undefined ? { nextOffset } : {}),
    });
};

const flatDefinitionInput = (
    definitionSchema: JsonSchema,
    scopeProperties: Readonly<Record<string, JsonSchema>>,
    extraProperties: Readonly<Record<string, JsonSchema>> = {},
): JsonSchema => {
    const deref = typeof definitionSchema.$ref === "string"
        ? Validator.schemaByRef(definitionSchema.$ref)
        : undefined;
    const resolved: JsonSchema = isRecord(deref) ? deref : definitionSchema;
    const defs = isRecord(resolved.$defs) ? resolved.$defs : undefined;
    const branchEntry = Array.isArray(resolved.oneOf)
        ? { key: "oneOf" as const, rawBranches: resolved.oneOf }
        : Array.isArray(resolved.anyOf)
            ? { key: "anyOf" as const, rawBranches: resolved.anyOf }
            : null;
    if (branchEntry !== null) {
        const branches = branchEntry.rawBranches.map((rawBranch: unknown): JsonSchema => {
            const branch = isRecord(rawBranch) ? rawBranch : {};
            const ref = typeof branch.$ref === "string" && branch.$ref.startsWith("#/$defs/")
                ? defs?.[branch.$ref.slice("#/$defs/".length)]
                : undefined;
            const target = isRecord(ref) ? ref : branch;
            const branchProps = isRecord(target.properties) ? target.properties : {};
            const branchRequired = Array.isArray(target.required)
                ? target.required.filter((field: unknown): field is string => typeof field === "string" && field !== "type" && field !== "alias")
                : [];
            return {
                ...(typeof target.title === "string" ? { title: target.title } : {}),
                type: "object",
                additionalProperties: target.additionalProperties ?? false,
                ...(isRecord(target.patternProperties) ? { patternProperties: target.patternProperties } : {}),
                required: ["alias", ...branchRequired],
                properties: {
                    ...scopeProperties,
                    alias: { type: "string", minLength: 1 },
                    ...branchProps,
                    ...extraProperties,
                },
            };
        });
        return Object.freeze({
            [branchEntry.key]: branches,
            ...(defs === undefined ? {} : { $defs: defs }),
        });
    }
    const defProps = isRecord(resolved.properties) ? resolved.properties : {};
    const hasProps = isRecord(resolved.properties);
    const defRequired = Array.isArray(resolved.required)
        ? resolved.required.filter((field: unknown): field is string => typeof field === "string" && field !== "alias")
        : [];
    return Object.freeze({
        type: "object",
        additionalProperties: resolved.additionalProperties ?? !hasProps,
        ...(isRecord(resolved.patternProperties) ? { patternProperties: resolved.patternProperties } : {}),
        required: ["alias", ...defRequired],
        properties: {
            ...scopeProperties,
            alias: { type: "string", minLength: 1 },
            ...defProps,
            ...extraProperties,
        },
        ...(defs === undefined ? {} : { $defs: defs }),
    });
};

export default class Functionality {
    readonly #host: FunctionalityHost;
    readonly #adapters = new Map<string, HostFunctionalityAdapter>();
    readonly #owners = new Set<string>();
    readonly #schemas = new Map<string, Readonly<Partial<Record<FunctionalityVerb, JsonSchema>>>>();
    readonly #actionSchemas = new Map<string, Readonly<Partial<Record<FunctionalityVerb, JsonSchema>>>>();
    readonly #serviceSchemas = new Map<string, Readonly<Partial<Record<FunctionalityVerb, JsonSchema>>>>();
    readonly #families = new Map<string, WorkspaceFamily>();
    readonly #queues = new Map<string, Promise<unknown>>();
    readonly #admissions = new Map<Promise<unknown>, number>();
    readonly #preparations = new Map<number, Map<string, FunctionalityPreparationActivity>>();

    constructor(host: FunctionalityHost) {
        this.#host = host;
    }

    hasActivePreparations(): boolean {
        return this.#admissions.size > 0 || this.#preparations.size > 0;
    }

    // {§functionality-adapter} — registration publishes the family's client
    // actions and its workspace capability provider at once.
    register(adapter: HostFunctionalityAdapter): FunctionalityFamilyHandle {
        const { family, namespaceOwner } = adapter;
        if (!FAMILY.test(family)) throw new Error(`Functionality family '${family}' must match ${FAMILY}.`);
        if (this.#adapters.has(family)) throw new Error(`Functionality family '${family}' is already registered.`);
        if (namespaceOwner.trim().length === 0) throw new Error(`Functionality family '${family}' requires a namespace owner.`);
        if (this.#owners.has(namespaceOwner)) throw new Error(`Functionality namespace owner '${namespaceOwner}' is already registered.`);
        if (!isRecord(adapter.definitionSchema)) throw new Error(`Functionality family '${family}' requires a definition schema.`);
        const declaredScopes = allScopesOf(adapter);
        if (
            declaredScopes.length === 0
            || new Set(declaredScopes).size !== declaredScopes.length
            || declaredScopes.some((scope) => scope !== "service" && scope !== "workspace" && scope !== "session")
        ) {
            throw new Error(`Functionality family '${family}' declares invalid scopes.`);
        }
        const scopes = scopesOf(adapter);
        if (scopes.length === 0) {
            throw new Error(`Functionality family '${family}' declares invalid scopes.`);
        }
        const selectionScopes = selectionScopesOf(adapter);
        if (
            new Set(selectionScopes).size !== selectionScopes.length
            || selectionScopes.some((scope) => scope !== "session" || scopes.includes(scope))
            || (selectionScopes.length > 0 && !scopes.includes("workspace"))
        ) {
            throw new Error(`Functionality family '${family}' declares invalid selectionScopes.`);
        }
        const selectAndListScopes: readonly ("workspace" | "session")[] = [...scopes, ...selectionScopes];
        if (
            adapter.workspaceGate !== undefined
            && adapter.workspaceGate !== "exclusive"
            && adapter.workspaceGate !== "none"
        ) {
            throw new Error(`Functionality family '${family}' declares invalid workspaceGate.`);
        }
        const hasServiceScope = supportsServiceScope(adapter);
        // {§functionality-adapter}
        const { discovery } = adapter;
        if ((discovery === undefined) !== (adapter.discover === undefined)) {
            throw new Error(`Functionality family '${family}' must declare discovery exactly when it implements discover.`);
        }
        if (discovery !== undefined && (!Array.isArray(discovery.inputs) || discovery.inputs.length === 0
            || new Set(discovery.inputs).size !== discovery.inputs.length
            || discovery.inputs.some((input) => !Object.hasOwn(DISCOVER_INPUTS, input)))) {
            throw new Error(`Functionality family '${family}' declares invalid discovery inputs.`);
        }
        if (discovery?.required !== undefined && (!Array.isArray(discovery.required)
            || new Set(discovery.required).size !== discovery.required.length
            || discovery.required.some((input) => !discovery.inputs.includes(input))
            || (discovery.emptyListsAll === true && discovery.required.length > 0))) {
            throw new Error(`Functionality family '${family}' declares invalid required discovery inputs.`);
        }
        const scopeProperties: Readonly<Record<string, JsonSchema>> = scopes.length > 1
            ? { scope: { enum: [...scopes], description: `Definition scope; model calls default to ${scopes[0]}.` } }
            : {};
        const selectScopeProperties: Readonly<Record<string, JsonSchema>> = selectAndListScopes.length > 1
            ? {
                scope: {
                    enum: [...selectAndListScopes],
                    description: selectionScopes.includes("session")
                        ? "Target scope (session or workspace)."
                        : `Definition scope; model calls default to ${selectAndListScopes[0]}.`,
                },
            }
            : {};
        const withScopeProps = (schema: JsonSchema, props: Readonly<Record<string, JsonSchema>>): JsonSchema => {
            if (Object.keys(props).length === 0) return schema;
            const { $id: _id, ...source } = schema;
            if (!isRecord(source.properties)) throw new Error(`Functionality ${family} input has no property map.`);
            return { ...source, properties: { ...source.properties, ...props } };
        };
        const scopedInput = (schema: JsonSchema): JsonSchema => withScopeProps(schema, scopeProperties);
        const selectScopedInput = (schema: JsonSchema): JsonSchema => withScopeProps(schema, selectScopeProperties);
        const withExtraObjectProps = (schema: JsonSchema, extra: Readonly<Record<string, JsonSchema>>): JsonSchema => {
            if (Object.keys(extra).length === 0) return schema;
            const { $id: _id, ...source } = schema;
            if (!isRecord(source.properties)) return schema;
            return { ...source, properties: { ...source.properties, ...extra } };
        };
        // {§functionality-replacement} — a family that names definitions by their content supplies the
        // inputs of add and of the select verbs itself, and serves no replace.
        const { addressing } = adapter;
        if (addressing !== undefined && [addressing.add, addressing.select].some((schema) => !isRecord(schema) || !isRecord(schema.properties))) {
            throw new Error(`Functionality family '${family}' declares addressing without object input schemas.`);
        }
        const postureAddProps: Readonly<Record<string, JsonSchema>> = addressing === undefined && scopes.includes("workspace")
            ? { posture: { enum: ["active", "opt-in"] } }
            : {};
        const postureDisableProps: Readonly<Record<string, JsonSchema>> = addressing === undefined && scopes.includes("workspace")
            ? { posture: { enum: ["disabled", "opt-in"] } }
            : {};
        const servicePostureAddProps: Readonly<Record<string, JsonSchema>> = addressing === undefined
            ? { posture: { enum: ["active", "opt-in"] } }
            : {};
        const servicePostureDisableProps: Readonly<Record<string, JsonSchema>> = addressing === undefined
            ? { posture: { enum: ["disabled", "opt-in"] } }
            : {};
        const clientExtraProps = { ...adapter.actionAddProperties, ...postureAddProps };
        const serviceClientExtraProps = { ...adapter.actionAddProperties, ...servicePostureAddProps };
        const hasClientExtraProps = Object.keys(clientExtraProps).length > 0;
        const hasServiceClientExtraProps = Object.keys(serviceClientExtraProps).length > 0;
        const addInput: JsonSchema = addressing === undefined
            ? flatDefinitionInput(adapter.definitionSchema, scopeProperties)
            : scopedInput(addressing.add);
        const actionAddInput: JsonSchema = !hasClientExtraProps
            ? addInput
            : addressing === undefined
                ? flatDefinitionInput(adapter.definitionSchema, scopeProperties, clientExtraProps)
                : scopedInput({
                    ...addressing.add,
                    properties: { ...(isRecord(addressing.add.properties) ? addressing.add.properties : {}), ...clientExtraProps },
                });
        const listInput: JsonSchema = adapter.listProperties === undefined
            ? LIST_QUERY_INPUT
            : Object.freeze({
                type: "object",
                additionalProperties: false,
                properties: { ...listQuerySchema.properties, ...adapter.listProperties },
            });
        const baseSelectInput = addressing?.select ?? ALIAS_INPUT;
        const selectInput = selectScopedInput(baseSelectInput);
        // {§functionality-replacement} A family without discovery has no discover verb.
        const schemas: Readonly<Partial<Record<FunctionalityVerb, JsonSchema>>> = Object.freeze({
            list: selectScopedInput(listInput),
            ...(discovery === undefined ? {} : { discover: scopedInput(discoverInput(discovery)) }),
            add: addInput,
            ...(addressing === undefined ? { replace: addInput } : {}),
            enable: selectInput,
            disable: selectInput,
            remove: selectInput,
        });
        const actionDisableInput = withExtraObjectProps(selectInput, postureDisableProps);
        const actionSchemas: Readonly<Partial<Record<FunctionalityVerb, JsonSchema>>> = hasClientExtraProps || Object.keys(postureDisableProps).length > 0
            ? Object.freeze({
                ...schemas,
                add: actionAddInput,
                ...(addressing === undefined ? { replace: actionAddInput } : {}),
                disable: actionDisableInput,
            })
            : schemas;
        const serviceAddInput: JsonSchema = addressing === undefined
            ? flatDefinitionInput(adapter.definitionSchema, {}, serviceClientExtraProps)
            : hasServiceClientExtraProps
                ? {
                    ...addressing.add,
                    properties: { ...(isRecord(addressing.add.properties) ? addressing.add.properties : {}), ...serviceClientExtraProps },
                }
                : addressing.add;
        const serviceSelectInput: JsonSchema = baseSelectInput;
        const serviceDisableInput: JsonSchema = withExtraObjectProps(serviceSelectInput, servicePostureDisableProps);
        const serviceSchemas: Readonly<Partial<Record<FunctionalityVerb, JsonSchema>>> = Object.freeze({
            list: listInput,
            ...(discovery === undefined ? {} : { discover: discoverInput(discovery) }),
            add: serviceAddInput,
            ...(addressing === undefined ? { replace: serviceAddInput } : {}),
            enable: serviceSelectInput,
            disable: serviceDisableInput,
            remove: serviceSelectInput,
        });
        // {§functionality-model-projection} — the taught `add` example must satisfy the schema it teaches.
        if (adapter.example !== undefined) {
            const example = Validator.validateJsonSchemaInstance(addInput, adapter.example);
            if (!example.valid) {
                throw new Error(`Functionality family '${family}' teaches an add example that violates its own add input: ${JSON.stringify(example.errors)}`);
            }
        }
        this.#adapters.set(family, adapter);
        this.#owners.add(namespaceOwner);
        this.#schemas.set(family, schemas);
        this.#actionSchemas.set(family, actionSchemas);
        if (hasServiceScope) {
            this.#serviceSchemas.set(family, serviceSchemas);
        }
        void this.#documentBody(adapter);
        this.#host.registerWorkspaceCapabilityProvider(namespaceOwner, {
            activate: (context) => this.#activate(adapter, context),
            deactivate: (identity) => this.#deactivate(adapter, identity),
        });
        // {§functionality-coordinator} Client-only daemon-wide service scope for families declaring "service".
        if (hasServiceScope) {
            for (const verb of FUNCTIONALITY_VERBS) {
                const inputSchema = serviceSchemas[verb];
                if (inputSchema === undefined) continue;
                this.#host.registerModuleAction({
                    name: `service.${family}.${verb}`,
                    scope: "daemon",
                    residency: "none",
                    inputSchema,
                    outputSchema: verb === "list" ? LIST_RESULT : verb === "discover" ? DISCOVER_RESULT : MUTATION_RESULT,
                    handler: async (params, context) => {
                        if (context.scope !== "daemon") throw new Error(`service.${family}.${verb} requires a daemon-scoped context.`);
                        return (await this.invoke(family, verb, params, { scope: "service" }, "action")).body;
                    },
                });
            }
        }
        // {§functionality-coordinator} The action context binds one of the family's supported scopes.
        for (const scope of scopes) {
            for (const verb of FUNCTIONALITY_VERBS) {
                const inputSchema = actionSchemas[verb];
                if (inputSchema === undefined) continue;
                this.#host.registerModuleAction({
                    name: `${scope}.${family}.${verb}`,
                    scope,
                    residency: scope === "session" || verb === "list" || verb === "discover" ? "none" : "required",
                    inputSchema,
                    outputSchema: verb === "list" ? LIST_RESULT : verb === "discover" ? DISCOVER_RESULT : MUTATION_RESULT,
                    handler: async (params, context) => {
                        if (context.scope === "daemon" || context.scope !== scope) throw new Error(`${scope}.${family}.${verb} requires a ${scope}-scoped context.`);
                        const principal = {
                            ...(context.subject === undefined ? {} : { subject: context.subject }),
                            ...(context.actor === undefined ? {} : { actor: context.actor }),
                            ...(context.scopes === undefined ? {} : { scopes: context.scopes }),
                            ...(context.sessionName === undefined ? {} : { sessionName: context.sessionName }),
                            ...(context.isAdmin === undefined ? {} : { isAdmin: context.isAdmin }),
                            ...(context.scheduleAccess === undefined ? {} : { scheduleAccess: context.scheduleAccess }),
                        };
                        const identity: FunctionalityIdentity = context.scope === "session"
                            ? { workspaceId: context.workspaceId, sessionId: context.sessionId, scope, ...principal }
                            : { workspaceId: context.workspaceId, scope, ...principal };
                        return (await this.invoke(family, verb, params, identity, "action")).body;
                    },
                });
            }
        }
        for (const scope of selectionScopes) {
            const selectionVerbs: readonly FunctionalityVerb[] = ["list", "enable", "disable", "remove"];
            for (const verb of selectionVerbs) {
                const inputSchema = schemas[verb];
                if (inputSchema === undefined) continue;
                this.#host.registerModuleAction({
                    name: `${scope}.${family}.${verb}`,
                    scope,
                    residency: "none",
                    inputSchema,
                    outputSchema: verb === "list" ? LIST_RESULT : MUTATION_RESULT,
                    handler: async (params, context) => {
                        if (context.scope !== "session") throw new Error(`${scope}.${family}.${verb} requires a session-scoped context.`);
                        const principal = {
                            ...(context.subject === undefined ? {} : { subject: context.subject }),
                            ...(context.actor === undefined ? {} : { actor: context.actor }),
                            ...(context.scopes === undefined ? {} : { scopes: context.scopes }),
                            ...(context.sessionName === undefined ? {} : { sessionName: context.sessionName }),
                            ...(context.isAdmin === undefined ? {} : { isAdmin: context.isAdmin }),
                            ...(context.scheduleAccess === undefined ? {} : { scheduleAccess: context.scheduleAccess }),
                        };
                        const identity: FunctionalityIdentity = {
                            workspaceId: context.workspaceId,
                            sessionId: context.sessionId,
                            scope,
                            ...principal,
                        };
                        return (await this.invoke(family, verb, params, identity, "action")).body;
                    },
                });
            }
        }
        return {
            invoke: (verb, params, identity, caller = "action") => this.invoke(family, verb, params, identity, caller),
            refresh: (identity, options) => this.refresh(family, identity, options),
            refreshAll: (options) => this.refreshAllWorkspaces(family, options),
        };
    }

    async ready(): Promise<void> {
        await Promise.all(this.#documentBodies.values());
    }

    // {§operator-config-workspace-settings} — optional adapter-owned confinement posture for a registered family.
    policy(family: string): object | undefined {
        return this.#adapters.get(family)?.policy?.();
    }

    async resolveCallingSessionName(workspaceId: number, sessionId: number): Promise<string | null> {
        const authority = await this.#host.resolveSessionAuthority?.(workspaceId, sessionId);
        return authority?.sessionName ?? null;
    }

    // Republish a family's unchanged state for one workspace — a live catalog
    // change, not a lifecycle mutation. Serialized like every publication.
    // `gate: "none"` publishes inside the caller's own held turn (turn admission
    // refreshing a family before packet assembly) instead of contending for
    // workspace exclusivity it could never win.
    // `ifChanged` republishes only when the enabled definitions differ from the ones the resident
    // publication prepared ({§functionality-inspection}).
    async refresh(
        family: string,
        identity: WorkspaceCapabilityIdentity,
        options: { readonly gate?: WorkspaceCapabilityGate; readonly ifChanged?: boolean } = {},
    ): Promise<void> {
        this.#host.signal.throwIfAborted();
        const adapter = this.#adapter(family);
        const gate: WorkspaceCapabilityGate = usesExclusiveWorkspaceGate(adapter) ? (options.gate ?? "wait") : "none";
        await this.#withWorkspaceGate(
            identity.workspaceId, adapter.namespaceOwner, gate,
            () => this.#serialize(this.#key(identity.workspaceId, family), async () => {
                this.#host.signal.throwIfAborted();
                const current = this.#families.get(this.#key(identity.workspaceId, family));
                if (current === undefined) {
                    if (options.ifChanged !== true) {
                        this.#host.functionalityChanged?.(identity.workspaceId, null, adapter.family);
                    }
                    return;
                }
                const hasUnavailable =
                    current.prepared !== null &&
                    [...current.prepared.outcomes.values()].some((outcome) => outcome.state === "unavailable");
                if (!hasUnavailable && options.ifChanged === true && current.configurationFailure === null) {
                    try {
                        if (FunctionalityState.sameDefinitions(await this.#publishable(adapter, identity, current.state), current.enabled)) return;
                    } catch (cause) {
                        if (!(cause instanceof ConfigurationError)) throw cause;
                        // The normal publication below withdraws the invalid family's capabilities.
                    }
                }
                await this.#publish(adapter, identity, current.state, {
                    failure: "publish-unavailable",
                    configurationFailure: "contain",
                    retain: () => this.#host.retainWorkspace(identity.workspaceId),
                    ...(options.ifChanged === true ? { ifChanged: true } : {}),
                });
            }),
        );
    }

    async refreshAllWorkspaces(
        family: string,
        options: { readonly gate?: WorkspaceCapabilityGate; readonly ifChanged?: boolean } = {},
    ): Promise<void> {
        this.#host.signal.throwIfAborted();
        for (const workspaceId of this.#host.activeWorkspaceIds?.() ?? []) {
            try {
                await this.refresh(family, { workspaceId }, options);
            } catch (cause) {
                if (cause instanceof OperationFailureError && cause.result.status === 409) continue;
                throw cause;
            }
        }
    }

    families(): string[] {
        return [...this.#adapters.keys()].toSorted();
    }

    familyScopes(): Record<string, readonly FunctionalityScope[]> {
        const out: Record<string, readonly FunctionalityScope[]> = {};
        for (const family of this.families()) {
            const adapter = this.#adapters.get(family)!;
            out[family] = canonicalScopesOf(adapter);
        }
        return out;
    }

    familyEntries(workspaceId?: number): readonly FunctionalityFamilyEntry[] {
        return this.families().map((family) => {
            const adapter = this.#adapters.get(family)!;
            const slot = workspaceId === undefined ? undefined : this.#families.get(this.#key(workspaceId, family));
            return {
                family,
                summary: adapter.summary,
                ...(adapter.traits === undefined ? {} : { traits: adapter.traits }),
                inputSchemas: this.#schemas.get(family)!,
                ...(adapter.example === undefined ? {} : { example: adapter.example }),
                ...(adapter.discovery === undefined ? {} : { discovery: adapter.discovery }),
                documentBody: slot?.documentBody ?? this.#resolvedDocumentBodies.get(family) ?? "",
                configurationFailure: slot?.configurationFailure ?? null,
            };
        });
    }

    #orderedAdapters(): readonly HostFunctionalityAdapter[] {
        const list = [...this.#adapters.values()];
        const skillsIdx = list.findIndex((a) => a.family === "skills");
        const mcpIdx = list.findIndex((a) => a.family === "mcp");
        if (skillsIdx !== -1 && mcpIdx !== -1 && mcpIdx > skillsIdx) {
            const [mcpAdapter] = list.splice(mcpIdx, 1);
            list.splice(skillsIdx, 0, mcpAdapter);
        }
        return list;
    }

    // {§functionality-inspection} — every family that reads out-of-band state republishes it if it changed.
    async refreshChanged(identity: WorkspaceCapabilityIdentity): Promise<void> {
        for (const adapter of this.#orderedAdapters()) {
            if (this.#families.get(this.#key(identity.workspaceId, adapter.family))?.configurationFailure != null) {
                await this.refresh(adapter.family, identity, { gate: "none" });
                continue;
            }
            try {
                await adapter.refreshIfChanged?.(identity);
            } catch (cause) {
                if (!(cause instanceof ConfigurationError)) throw cause;
                await this.refresh(adapter.family, identity, { gate: "none" });
            }
        }
    }

    // {§operator-config-precedence} — when operator `.env` layers reload, every family whose
    // service definitions or configuration changed republishes on warm workspaces.
    async refreshAllIfChanged(
        identity: WorkspaceCapabilityIdentity,
        options: { readonly gate?: WorkspaceCapabilityGate } = {},
    ): Promise<void> {
        for (const adapter of this.#orderedAdapters()) {
            await this.refresh(adapter.family, identity, { ...options, ifChanged: true });
        }
    }

    configurationNotices(workspaceId: number): readonly Notice[] {
        return [...this.#adapters].flatMap(([family, adapter]) => {
            const cause = this.#families.get(this.#key(workspaceId, family))?.configurationFailure?.error;
            return [
                ...(cause == null ? [] : [ConfigurationDiagnostics.notice(family, cause)]),
                ...(adapter.configurationNotices?.({ workspaceId }) ?? []),
            ];
        });
    }

    // Join outstanding invocations before inspecting or closing durable state.
    // Rejections have already been delivered to their action or execution stream.
    async settle(workspaceId?: number): Promise<void> {
        await Promise.allSettled([
            ...[...this.#queues]
                .filter(([key]) => workspaceId === undefined || key.startsWith(`${workspaceId}:`))
                .map(([, queue]) => queue),
            ...[...this.#admissions]
                .filter(([, id]) => workspaceId === undefined || id === workspaceId)
                .map(([pending]) => pending),
        ]);
    }

    // {§functionality-model-projection} — the family-generated documents of every
    // published family for one workspace, projected under each reader's generated subtree.
    // {§functionality-model-projection} — read once per family from the adapter's package, the same
    // `docs/<tag>.md` rule runtimes use. A family that ships no file has a header-only document.
    #documentBodies = new Map<string, Promise<string>>();
    #resolvedDocumentBodies = new Map<string, string>();

    #documentBody(adapter: HostFunctionalityAdapter): Promise<string> {
        let body = this.#documentBodies.get(adapter.family);
        if (body === undefined) {
            body = (adapter.docsDir === undefined
                ? Promise.resolve("")
                : DocFile.read(adapter.docsDir, adapter.family).then((text) => text ?? ""))
                .then((resolved) => {
                    this.#resolvedDocumentBodies.set(adapter.family, resolved);
                    return resolved;
                });
            this.#documentBodies.set(adapter.family, body);
        }
        return body;
    }

    // Each document carries its family so the projection can follow the family's admission ({§tools-resource-materialization}).
    documents(workspaceId: number): Array<{ family: string; pathname: string; content: string }> {
        const out: Array<{ family: string; pathname: string; content: string }> = [];
        const prefix = `${workspaceId}:`;
        for (const [key, entry] of this.#families) {
            if (!key.startsWith(prefix) || entry.prepared === null) continue;
            const family = key.slice(prefix.length);
            for (const document of entry.prepared.documents) {
                const pathname = document.pathname.startsWith("/") ? document.pathname : `/${document.pathname}`;
                out.push({ family, pathname, content: document.content });
            }
        }
        return out;
    }

    async invokeAction(
        name: string,
        params: Readonly<Record<string, unknown>>,
        context: ModuleActionContext,
    ): Promise<FunctionalityInvocation> {
        if (this.#host.invokeModuleAction === undefined) {
            throw new Error(`Module action '${name}' is unavailable in this coordinator host.`);
        }
        let resolvedContext = context;
        if (
            context.scope !== "daemon"
            && context.sessionId !== undefined
            && (context.isAdmin === undefined || context.scheduleAccess === undefined)
            && this.#host.resolveSessionAuthority !== undefined
        ) {
            const authority = await this.#host.resolveSessionAuthority(context.workspaceId, context.sessionId);
            if (authority !== null) {
                resolvedContext = {
                    ...context,
                    ...(context.sessionName === undefined ? { sessionName: authority.sessionName } : {}),
                    ...(context.isAdmin === undefined ? { isAdmin: authority.isAdmin } : {}),
                    ...(authority.scheduleAccess !== undefined && context.scheduleAccess === undefined
                        ? { scheduleAccess: authority.scheduleAccess }
                        : {}),
                };
            }
        }
        const body = await this.#host.invokeModuleAction(name, params, resolvedContext);
        const status = isRecord(body) && typeof body.status === "number" ? body.status : 200;
        return { status, body };
    }

    // The one lifecycle entry for both projections ({§functionality-model-projection}).
    async invoke(
        family: string,
        verb: FunctionalityVerb,
        params: unknown,
        identity: FunctionalityIdentity,
        caller: FunctionalityCaller,
        options: FunctionalityInvocationOptions = {},
        signal = this.#host.signal,
    ): Promise<FunctionalityInvocation> {
        const lifetime = signal === this.#host.signal ? signal : AbortSignal.any([this.#host.signal, signal]);
        lifetime.throwIfAborted();
        try {
            return await this.#invoke(family, verb, params, identity, caller, options, lifetime);
        } catch (cause) {
            if (!(cause instanceof ConfigurationError)) throw cause;
            throw Functionality.#configurationFailure(family, cause);
        }
    }

    static #configurationFailure(family: string, cause: ConfigurationError): OperationFailureError {
        return new OperationFailureError(Results.failure("functionality", "configuration-invalid", 503, cause.message, {}, {
            family,
            key: cause.key,
            retryable: false,
        }), { cause });
    }

    async #trackAdmission<T>(workspaceId: number, pending: Promise<T>): Promise<T> {
        this.#admissions.set(pending, workspaceId);
        try {
            return await pending;
        } finally {
            this.#admissions.delete(pending);
        }
    }

    static #operationWorkingForm(
        family: string,
        verb: FunctionalityVerb,
        adapter: HostFunctionalityAdapter,
    ): string | null {
        if (verb === "list") {
            return `mcp({ server: "plurnk", tool: ${JSON.stringify(family)}, aside: "...", arguments: {} })`;
        }
        if (verb === "discover") {
            const primaryInput = adapter.discovery?.inputs[0] ?? "query";
            return `mcp({ server: "plurnk", tool: ${JSON.stringify(family)}, aside: "...", arguments: ${JSON.stringify({ discover: `<${primaryInput}>` })} })`;
        }
        if ((verb === "add" || verb === "replace") && adapter.example !== undefined) {
            const exampleObj: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(adapter.example)) {
                if (family === "members" && (k === "files" || k === "file")) {
                    exampleObj.path = v;
                } else {
                    exampleObj[k] = v;
                }
            }
            return `mcp({ server: "plurnk", tool: ${JSON.stringify(family)}, aside: "...", arguments: ${JSON.stringify(exampleObj)} })`;
        }
        if (verb === "enable" || verb === "disable") {
            const selector = family === "members"
                ? { path: "<glob>", enabled: verb === "enable" }
                : { alias: "<alias>", enabled: verb === "enable" };
            return `mcp({ server: "plurnk", tool: ${JSON.stringify(family)}, aside: "...", arguments: ${JSON.stringify(selector)} })`;
        }
        if (verb === "remove") {
            const selector = family === "members"
                ? { path: "<glob>", remove: true }
                : { alias: "<alias>", remove: true };
            return `mcp({ server: "plurnk", tool: ${JSON.stringify(family)}, aside: "...", arguments: ${JSON.stringify(selector)} })`;
        }
        return null;
    }

    async #invoke(
        family: string,
        verb: FunctionalityVerb,
        params: unknown,
        identity: FunctionalityIdentity,
        caller: FunctionalityCaller,
        options: FunctionalityInvocationOptions,
        signal: AbortSignal,
    ): Promise<FunctionalityInvocation> {
        const adapter = this.#adapter(family);
        if (identity.scope === "service") {
            if (caller === "operation") {
                throw failure(family, "service-scope-client-only", 403, `Service-scoped ${family} operations are client-only.`, { retryable: false });
            }
            const serviceFamilySchemas = this.#serviceSchemas.get(family);
            if (serviceFamilySchemas === undefined) {
                throw failure(family, "scope-unsupported", 400, `Service scope is not supported for '${family}'.`, { retryable: false });
            }
            const serviceSchema = serviceFamilySchemas[verb];
            if (serviceSchema === undefined) throw new Error(`Functionality family '${family}' serves no ${verb}.`);
            const validation = Validator.validateJsonSchemaInstance(serviceSchema, params);
            if (!validation.valid) {
                const diagnostic = Functionality.#formatSchemaDiagnostic(validation.errors);
                throw failure(family, "arguments-invalid", 400, `${family} ${verb} arguments do not match their schema.`, {
                    errors: validation.errors,
                    ...(diagnostic === null ? {} : { diagnostic }),
                    retryable: false,
                });
            }
            const input = isRecord(params) ? params : {};
            if (verb === "discover") {
                return { status: 200, body: await this.#discover(adapter, input, { scope: "service" }, caller) };
            }
            return this.#serialize(`service:${family}`, () => this.#invokeForService(adapter, verb, input, signal));
        }
        if (
            isRecord(params)
            && params.scope === "session"
            && selectionScopesOf(adapter).includes("session")
            && (verb === "add" || verb === "replace" || verb === "discover")
        ) {
            throw failure(
                family,
                "scope-unsupported",
                400,
                `Session scope on '${family}' supports list, enable, disable, and remove; ${verb} definitions in workspace scope.`,
                { retryable: false },
            );
        }
        const familySchemas = caller === "action"
            ? this.#actionSchemas.get(family)!
            : this.#schemas.get(family)!;
        const schema = familySchemas[verb];
        // Neither projection offers a verb the family does not serve ({§functionality-replacement}).
        if (schema === undefined) throw new Error(`Functionality family '${family}' serves no ${verb}.`);
        const validation = Validator.validateJsonSchemaInstance(schema, params);
        if (!validation.valid) {
            const recovery = caller === "operation" ? Functionality.#operationWorkingForm(family, verb, adapter) : null;
            const diagnostic = caller === "action" ? Functionality.#formatSchemaDiagnostic(validation.errors) : null;
            throw failure(family, "arguments-invalid", 400, `${family} ${verb} arguments do not match their schema.`, {
                errors: validation.errors,
                ...(diagnostic === null ? {} : { diagnostic }),
                ...(recovery === null ? {} : { recovery }),
                retryable: false,
            });
        }
        const input = isRecord(params) ? params : {};
        const allowedScopes: readonly ("workspace" | "session")[] =
            verb === "list" || verb === "enable" || verb === "disable" || verb === "remove"
                ? [...scopesOf(adapter), ...selectionScopesOf(adapter)]
                : scopesOf(adapter);
        const defaultScope =
            input.scope === undefined
            && identity.scope === undefined
            && caller === "operation"
            && identity.sessionId !== undefined
            && identity.writer !== "client"
            && identity.writer !== "_plurnk"
            && !scopesOf(adapter).includes("session")
            && selectionScopesOf(adapter).includes("session")
            && allowedScopes.includes("session")
                ? await this.#resolveModelSelectionScope(adapter, verb, input, identity.workspaceId, identity.sessionId)
                : scopesOf(adapter)[0];
        const requested = input.scope ?? identity.scope ?? defaultScope;
        const scope = allowedScopes.find((candidate) => candidate === requested);
        if (scope === undefined || (identity.scope !== undefined && identity.scope !== scope)) {
            throw failure(family, "scope-mismatch", 400, `The ${family} operation's scope does not match its bound context.`, { retryable: false });
        }
        if (scope === "session" && input.posture !== undefined) {
            const rawPosture = typeof input.posture === "string" ? input.posture : JSON.stringify(input.posture);
            throw failure(family, "posture-unsupported", 400, `Posture '${rawPosture}' applies at service or workspace scope, not session scope.`, { retryable: false });
        }
        let boundIdentity: WorkspaceScopedIdentity = { ...identity, scope };
        if (
            caller === "operation"
            && boundIdentity.sessionId !== undefined
            && (
                boundIdentity.isAdmin === undefined
                || boundIdentity.scheduleAccess === undefined
                || (boundIdentity.initiatedAt === undefined && boundIdentity.writer !== "client")
            )
            && this.#host.resolveSessionAuthority !== undefined
        ) {
            const authority = await this.#host.resolveSessionAuthority(boundIdentity.workspaceId, boundIdentity.sessionId);
            if (authority !== null) {
                boundIdentity = {
                    ...boundIdentity,
                    ...(boundIdentity.sessionName === undefined ? { sessionName: authority.sessionName } : {}),
                    ...(boundIdentity.isAdmin === undefined ? { isAdmin: authority.isAdmin } : {}),
                    ...(authority.scheduleAccess !== undefined && boundIdentity.scheduleAccess === undefined
                        ? { scheduleAccess: authority.scheduleAccess }
                        : {}),
                    ...(authority.initiatedAt !== undefined && boundIdentity.initiatedAt === undefined && boundIdentity.writer !== "client"
                        ? { initiatedAt: authority.initiatedAt }
                        : {}),
                };
            }
        }
        if (verb === "discover") {
            const { scope: _scope, ...query } = input;
            return { status: 200, body: await this.#trackAdmission(boundIdentity.workspaceId, this.#discover(adapter, query, boundIdentity, caller)) };
        }
        // {§functionality-coordinator} — a session-scoped family's list and mutations act for the invoking
        // Session. The state is that Session's and nothing resident changes, so they serialize on the
        // Session's own lane and take no workspace exclusivity: a Session shapes its environment while
        // its siblings run.
        if (scope === "session") {
            const sessionId = Functionality.#sessionOf(adapter, boundIdentity);
            if (!scopesOf(adapter).includes("session") && selectionScopesOf(adapter).includes("session")) {
                return this.#invokeSelectionForSession(adapter, verb, input, boundIdentity, sessionId, caller, options, signal);
            }
            return this.#trackAdmission(
                boundIdentity.workspaceId,
                this.#serialize(`${this.#key(boundIdentity.workspaceId, family)}:${sessionId}`, () => this.#invokeForSession(adapter, verb, input, boundIdentity, sessionId, caller, signal)),
            );
        }
        if (verb === "list") {
            const { scope: _scope, ...listQuery } = input;
            return { status: 200, body: await this.#trackAdmission(boundIdentity.workspaceId, this.#list(adapter, boundIdentity, listQuery)) };
        }
        const mutate = () => this.#serialize(this.#key(boundIdentity.workspaceId, family), () => this.#mutate(adapter, verb, input, boundIdentity, caller, signal));
        // {§module-workspace-residency} — a snapshot-independent family (`workspaceGate: "none"`, such as `env`
        // or `schedule`) publishes no resident runtimes or documents, so its workspace mutations serialize on
        // the family's `(workspaceId, family)` lane without contending for `#workspaceGate` exclusivity or
        // yielding an in-flight turn's shared lease.
        if (!usesExclusiveWorkspaceGate(adapter)) {
            const outcome = await this.#trackAdmission(boundIdentity.workspaceId, mutate());
            if (outcome.aliases.length > 0) options?.onAuthorizationRequired?.(outcome.aliases);
            return outcome.invocation;
        }
        const publish = () => this.#withWorkspaceGate(boundIdentity.workspaceId, adapter.namespaceOwner, caller === "operation" ? "wait" : "try", mutate, signal);
        return caller === "operation"
            ? this.#host.atWorkspaceBoundary(boundIdentity.workspaceId, async () => {
                const outcome = await publish();
                if (outcome.aliases.length > 0) options?.onAuthorizationRequired?.(outcome.aliases);
                return outcome.invocation;
            })
            : (await publish()).invocation;
    }

    // A session-scoped verb that names no Session is a defect at the projection, never a client
    // failure: both projections name the Session ({§functionality-model-projection}).
    static #sessionOf(adapter: HostFunctionalityAdapter, identity: WorkspaceScopedIdentity): number {
        if (identity.sessionId === undefined) throw new Error(`${adapter.family} is session-scoped; the invocation names no Session.`);
        return identity.sessionId;
    }

    #adapter(family: string): HostFunctionalityAdapter {
        const adapter = this.#adapters.get(family);
        if (adapter === undefined) throw failure(family, "family-unknown", 404, `No Functionality family '${family}' is registered.`, { retryable: false });
        return adapter;
    }

    #key(workspaceId: number, family: string): string {
        return `${workspaceId}:${family}`;
    }

    #serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
        const previous = this.#queues.get(key) ?? Promise.resolve();
        const next = previous.catch(() => undefined).then(work);
        this.#queues.set(key, next);
        return next;
    }

    async #withWorkspaceGate<T>(workspaceId: number, owner: string, gate: WorkspaceCapabilityGate, run: () => Promise<T>, signal = this.#host.signal): Promise<T> {
        const pending = this.#host.withWorkspaceGate(workspaceId, owner, gate, run, signal);
        this.#admissions.set(pending, workspaceId);
        try { return await pending; }
        finally { this.#admissions.delete(pending); }
    }

    async #activate(adapter: HostFunctionalityAdapter, context: WorkspaceCapabilityIdentity & { readonly retain: () => () => void }): Promise<void> {
        const identity = { workspaceId: context.workspaceId };
        await this.#serialize(this.#key(identity.workspaceId, adapter.family), async () => {
            this.#host.signal.throwIfAborted();
            const state = await this.#loadState(adapter, identity.workspaceId);
            await this.#publish(adapter, identity, state, { failure: "publish-unavailable", configurationFailure: "contain", retain: context.retain });
        });
    }

    async #deactivate(adapter: HostFunctionalityAdapter, identity: WorkspaceCapabilityIdentity): Promise<void> {
        await this.#serialize(this.#key(identity.workspaceId, adapter.family), async () => {
            const key = this.#key(identity.workspaceId, adapter.family);
            const family = this.#families.get(key);
            this.#families.delete(key);
            if (family?.prepared !== null && family?.prepared !== undefined) {
                await adapter.teardown(family.prepared.snapshot, identity);
            }
        });
    }

    async #loadServiceState(adapter: HostFunctionalityAdapter): Promise<FamilyState> {
        const raw = this.#host.readServiceModuleState === undefined
            ? null
            : await this.#host.readServiceModuleState(adapter.namespaceOwner);
        return FunctionalityState.parseState(adapter, raw, "service", "service");
    }

    async #loadState(adapter: HostFunctionalityAdapter, workspaceId: number): Promise<FamilyState> {
        return FunctionalityState.parseState(adapter, await this.#host.readWorkspaceModuleState(workspaceId, adapter.namespaceOwner), `workspace ${workspaceId}`, "workspace");
    }

    async #loadSessionState(adapter: HostFunctionalityAdapter, sessionId: number): Promise<FamilyState> {
        return FunctionalityState.parseState(adapter, await this.#host.readSessionModuleState(sessionId, adapter.namespaceOwner), `session ${sessionId}`, "session");
    }

    #effective(adapter: HostFunctionalityAdapter, identity: FunctionalityIdentity, state: FamilyState): Promise<Map<string, EffectiveDefinition>> {
        return FunctionalityState.effective(adapter, identity, state, {
            loadServiceState: () => this.#loadServiceState(adapter),
            loadWorkspaceState: (workspaceId) => this.#loadState(adapter, workspaceId),
        });
    }

    async #projectDefinitions(
        adapter: HostFunctionalityAdapter,
        identity: WorkspaceScopedIdentity,
        family: WorkspaceFamily | undefined,
        effective: ReadonlyMap<string, EffectiveDefinition>,
    ): Promise<FunctionalityDefinitionState[]> {
        // Fresh resolution supersedes a failed source read, not a failed preparation.
        if (family?.configurationFailure?.phase === "preparation") throw family.configurationFailure.error;
        const outcomes = family?.prepared?.outcomes;
        // {§functionality-inspection} — an enabled definition no resident publication has prepared, whether
        // the family is cold or the definition arrived out of band since, falls back to coldOutcomes or dormant.
        const visible = [...effective.values()].filter((definition) =>
            adapter.canViewDefinition === undefined
            || adapter.canViewDefinition(definition.alias, definition.definition, identity),
        );
        const residentOutcomes = new Map<string, FunctionalityOutcome>();
        let needsColdOutcomes = false;
        const hasSessionSelection = selectionScopesOf(adapter).includes("session");
        for (const definition of visible) {
            const preparedBinding = family?.enabled.get(definition.alias);
            const currentBinding = FunctionalityState.binding(definition);
            const matchesPrepared =
                preparedBinding !== undefined
                && (isDeepStrictEqual(preparedBinding, currentBinding)
                    || (hasSessionSelection
                        && definition.origin === "session"
                        && isDeepStrictEqual(preparedBinding.definition, currentBinding.definition)
                        && isDeepStrictEqual(preparedBinding.context, currentBinding.context)));
            const outcome = matchesPrepared
                ? outcomes?.get(definition.alias)
                : undefined;
            if (outcome !== undefined) {
                residentOutcomes.set(definition.alias, outcome);
            } else if (definition.enabled) {
                needsColdOutcomes = true;
            }
        }
        const cold = adapter.coldOutcomes !== undefined && needsColdOutcomes
            ? await adapter.coldOutcomes(FunctionalityState.enabled(effective), { ...identity, scope: "workspace" })
            : undefined;
        return visible.map((definition) => {
            const resident = residentOutcomes.get(definition.alias);
            if (resident !== undefined) {
                return FunctionalityState.projection(definition, resident);
            }
            const coldOutcome = definition.enabled ? cold?.get(definition.alias) : undefined;
            const coldDetail = coldOutcome?.state === "active" ? coldOutcome.detail : undefined;
            return FunctionalityState.projection(definition, {
                state: "dormant",
                ...(coldDetail === undefined ? {} : { detail: coldDetail }),
            });
        });
    }

    async #list(
        adapter: HostFunctionalityAdapter,
        identity: WorkspaceScopedIdentity,
        query: FunctionalityListQuery & Readonly<Record<string, unknown>> = {},
    ): Promise<FunctionalityListResult> {
        const family = this.#families.get(this.#key(identity.workspaceId, adapter.family));
        const state = family?.state ?? await this.#loadState(adapter, identity.workspaceId);
        const effective = await this.#effective(adapter, identity, state);
        const projections = await this.#projectDefinitions(adapter, identity, family, effective);
        return filterAndPageList(adapter, projections, query);
    }

    static #formatSchemaDiagnostic(
        errors: ReadonlyArray<{ readonly instanceLocation?: string; readonly error?: string }>,
    ): string | null {
        return Validator.formatLeafError(errors);
    }

    async #discover(
        adapter: HostFunctionalityAdapter,
        query: FunctionalityDiscoverQuery,
        identity: FunctionalityIdentity,
        caller: FunctionalityCaller = "operation",
    ): Promise<FunctionalityDiscoverResult> {
        // Registration pairs a declared discovery with its implementation ({§functionality-adapter}).
        const raw = await adapter.discover!(query, identity, caller);
        if (isDiscoverPage(raw)) {
            return Validator.assertFunctionalityDiscoverResult({
                family: adapter.family,
                candidates: [...raw.candidates],
                ...(raw.total !== undefined ? { total: raw.total } : {}),
                ...(raw.nextCursor !== undefined ? { nextCursor: raw.nextCursor } : {}),
            });
        }
        let offset = 0;
        if (query.cursor !== undefined) {
            const match = OFFSET_CURSOR.exec(query.cursor);
            const parsed = match === null ? Number.NaN : Number.parseInt(match[1] ?? "", 10);
            if (!Number.isSafeInteger(parsed) || parsed < 0) {
                throw failure(adapter.family, "cursor-invalid", 400, "Discovery cursor is invalid.", { retryable: false });
            }
            offset = parsed;
        }
        const total = raw.length;
        const candidates = query.limit === undefined
            ? raw.slice(offset)
            : raw.slice(offset, offset + query.limit);
        const nextCursor = query.limit !== undefined && offset + candidates.length < total
            ? `offset:${String(offset + candidates.length)}`
            : undefined;
        return Validator.assertFunctionalityDiscoverResult({
            family: adapter.family,
            candidates: [...candidates],
            total,
            ...(nextCursor !== undefined ? { nextCursor } : {}),
        });
    }

    async #invokeForService(
        adapter: HostFunctionalityAdapter,
        verb: FunctionalityVerb,
        input: Record<string, unknown>,
        signal: AbortSignal,
    ): Promise<FunctionalityInvocation> {
        signal.throwIfAborted();
        const identity: FunctionalityIdentity = { scope: "service" };
        const state = await this.#loadServiceState(adapter);
        const effective = await this.#effective(adapter, identity, state);
        if (verb === "list") {
            const projections = [...effective.values()].map((definition) =>
                FunctionalityState.projection(definition, { state: "dormant" }),
            );
            return { status: 200, body: filterAndPageList(adapter, projections, input) };
        }
        if (this.#host.replaceServiceModuleState === undefined) {
            throw new Error(`Service-scoped ${adapter.family} persistence is unavailable in this coordinator host.`);
        }
        const transition = await FunctionalityState.transition(adapter, verb, input, identity, "action", state, effective);
        const nextState: FamilyState = { version: STATE_VERSION, definitions: transition.definitions };
        signal.throwIfAborted();
        await this.#host.replaceServiceModuleState(adapter.namespaceOwner, FunctionalityState.persisted(nextState));
        const hasSidecarPreparation = transition.admissions.some((admission) => admission.preparation !== undefined);
        if (hasSidecarPreparation) {
            await adapter.commitService?.(transition.admissions);
        }
        const effectiveAfter = await this.#effective(adapter, identity, nextState);
        const outcomes = new Map([...effectiveAfter.keys()].map((alias) => [alias, { state: "dormant" as const }]));
        this.#host.functionalityChanged?.(null, null, adapter.family);
        await this.refreshAllWorkspaces(adapter.family, {
            gate: usesExclusiveWorkspaceGate(adapter) ? "try" : "none",
            ifChanged: !hasSidecarPreparation,
        });
        return FunctionalityState.mutationResult(adapter, verb, transition, effectiveAfter, outcomes);
    }

    async #mutate(
        adapter: HostFunctionalityAdapter,
        verb: FunctionalityVerb,
        input: Record<string, unknown>,
        identity: WorkspaceScopedIdentity,
        caller: FunctionalityCaller,
        signal: AbortSignal,
    ): Promise<{ readonly invocation: FunctionalityInvocation; readonly aliases: readonly string[] }> {
        signal.throwIfAborted();
        const key = this.#key(identity.workspaceId, adapter.family);
        const family = this.#families.get(key);
        if (family === undefined) throw failure(adapter.family, "workspace-not-resident", 409, `Workspace ${identity.workspaceId} has no resident ${adapter.family} Functionality.`, { retryable: false });
        const effective = await this.#effective(adapter, identity, family.state);
        const transition = await FunctionalityState.transition(adapter, verb, input, identity, caller, family.state, effective);
        const nextState: FamilyState = { version: STATE_VERSION, definitions: transition.definitions };
        // Re-enabling an alias that is not active retries its preparation; an
        // already-active alias keeps its live attachment.
        const retry = verb === "enable" && family.prepared?.outcomes.get(transition.aliases[0])?.state !== "active";
        const publication = await this.#publish(adapter, identity, nextState, {
            failure: caller === "action" || verb === "replace" ? "reject" : "publish-unavailable",
            configurationFailure: "reject",
            retain: () => this.#host.retainWorkspace(identity.workspaceId),
            forceAlias: retry ? transition.aliases[0] : null,
            admissions: transition.admissions,
            signal,
        });
        const effectiveAfter = await this.#effective(adapter, identity, nextState);
        const invocation = FunctionalityState.mutationResult(adapter, verb, transition, effectiveAfter, publication.outcomes);
        const aliases = caller === "operation" && invocation.status === 202
            ? transition.aliases.filter((alias) => publication.outcomes.get(alias)?.state === "authorization-required")
            : [];
        return { invocation, aliases };
    }

    // {§functionality-coordinator} — the Session's own lane. State is read at each verb rather than held: the
    // spawn reads the same row, and a Session's row is written at its creation, so nothing in memory
    // could be more current than the table.
    async #invokeForSession(
        adapter: HostFunctionalityAdapter,
        verb: FunctionalityVerb,
        input: Record<string, unknown>,
        identity: WorkspaceScopedIdentity,
        sessionId: number,
        caller: FunctionalityCaller,
        signal: AbortSignal,
    ): Promise<FunctionalityInvocation> {
        signal.throwIfAborted();
        const state = await this.#loadSessionState(adapter, sessionId);
        const effective = await this.#effective(adapter, identity, state);
        if (verb === "list") {
            const { scope: _scope, ...listQuery } = input;
            const prepared = await this.#prepareForSession(adapter, identity, effective, "publish-unavailable", [], signal);
            try { signal.throwIfAborted(); }
            catch (cause) { return Functionality.#abort(prepared, cause); }
            prepared.publish();
            await prepared.commit();
            const projections = [...effective.values()].map((definition) => FunctionalityState.projection(definition, prepared.outcomes.get(definition.alias)));
            return { status: 200, body: filterAndPageList(adapter, projections, listQuery) };
        }
        const transition = await FunctionalityState.transition(adapter, verb, input, identity, caller, state, effective);
        const nextState: FamilyState = { version: STATE_VERSION, definitions: transition.definitions };
        const effectiveAfter = await this.#effective(adapter, identity, nextState);
        const prepared = await this.#prepareForSession(adapter, identity, effectiveAfter, caller === "action" || verb === "replace" ? "reject" : "publish-unavailable", transition.admissions, signal);
        try {
            signal.throwIfAborted();
            await this.#host.replaceSessionModuleState(sessionId, adapter.namespaceOwner, FunctionalityState.persisted(nextState));
        } catch (cause) {
            return Functionality.#abort(prepared, cause);
        }
        prepared.publish();
        await prepared.commit();
        this.#host.functionalityChanged?.(identity.workspaceId, sessionId, adapter.family);
        return FunctionalityState.mutationResult(adapter, verb, transition, effectiveAfter, prepared.outcomes);
    }

    // A session-scoped family's preparation yields outcomes only. It holds no residency — no runtimes,
    // documents or snapshot ({§module-workspace-residency}) — because its definitions are read at the
    // spawn that uses them rather than leased and cooled; the coordinator enforces that here.
    async #prepareForSession(
        adapter: HostFunctionalityAdapter,
        identity: WorkspaceScopedIdentity,
        effective: ReadonlyMap<string, EffectiveDefinition>,
        failureMode: "publish-unavailable" | "reject",
        admissions: readonly FunctionalityAdmission[] = [],
        signal = this.#host.signal,
    ): Promise<FunctionalityPrepared<RuntimeRegistration>> {
        const enabled = FunctionalityState.enabled(effective);
        const prepared = await this.#prepare(adapter, {
            workspaceId: identity.workspaceId, enabled, previous: null, failure: failureMode, admissions,
            progress: () => undefined,
            retain: () => this.#host.retainWorkspace(identity.workspaceId),
        }, signal);
        try {
            FunctionalityState.checkOutcomes(adapter, enabled, prepared);
            if ((prepared.runtimes?.length ?? 0) > 0 || prepared.documents.length > 0 || prepared.snapshot !== null) {
                throw new Error(`${adapter.family} is session-scoped and holds no residency, yet its preparation published runtimes, documents or a snapshot.`);
            }
        } catch (cause) {
            return Functionality.#abort(prepared, cause);
        }
        return prepared;
    }

    // {§functionality-coordinator} {§persona-discovery} — resolve effective session selection for a
    // `selectionScopes: ["session"]` family (`skills`, `mcp`) over workspace state, bound persona tokens,
    // and explicit `session_module_state` overrides.
    async resolveSessionSelection(
        family: string,
        workspaceId: number,
        sessionId: number,
    ): Promise<Map<string, EffectiveDefinition>> {
        const adapter = this.#adapter(family);
        const resident = this.#families.get(this.#key(workspaceId, adapter.family));
        const workspaceState = resident?.state ?? await this.#loadState(adapter, workspaceId);
        const [workspaceEffective, personaTokens, sessionState] = await Promise.all([
            this.#effective(adapter, { workspaceId, scope: "workspace" }, workspaceState),
            this.#host.readSessionPersonaTokens?.(workspaceId, sessionId, adapter.family) ?? Promise.resolve(undefined),
            this.#loadSessionState(adapter, sessionId),
        ]);
        return FunctionalityState.evaluateSessionSelection(workspaceEffective, personaTokens, sessionState, adapter.family);
    }

    async #resolveModelSelectionScope(
        adapter: HostFunctionalityAdapter,
        verb: FunctionalityVerb,
        input: Record<string, unknown>,
        workspaceId: number,
        sessionId: number,
    ): Promise<"workspace" | "session"> {
        if (verb === "list") return "session";
        const alias = typeof input.alias === "string" ? input.alias : undefined;
        if (alias === undefined || alias.length === 0) return "workspace";
        const resident = this.#families.get(this.#key(workspaceId, adapter.family));
        const workspaceState = resident?.state ?? await this.#loadState(adapter, workspaceId);
        const [workspaceEffective, personaTokens, sessionState] = await Promise.all([
            this.#effective(adapter, { workspaceId, scope: "workspace" }, workspaceState),
            this.#host.readSessionPersonaTokens?.(workspaceId, sessionId, adapter.family) ?? Promise.resolve(undefined),
            this.#loadSessionState(adapter, sessionId),
        ]);
        if (sessionState.definitions[alias] !== undefined) return "session";
        if (verb === "remove") return "workspace";
        if (personaTokens !== undefined) return "session";
        const workspaceDef = workspaceEffective.get(alias);
        if (workspaceDef !== undefined && !workspaceDef.enabled && workspaceDef.posture === "opt-in") {
            return "session";
        }
        return "workspace";
    }

    async enabledSessionAliases(
        family: string,
        workspaceId: number,
        sessionId: number,
    ): Promise<ReadonlySet<string>> {
        const effective = await this.resolveSessionSelection(family, workspaceId, sessionId);
        const enabled = new Set<string>();
        for (const [alias, definition] of effective) {
            if (definition.enabled) enabled.add(alias);
        }
        return enabled;
    }

    async #invokeSelectionForSession(
        adapter: HostFunctionalityAdapter,
        verb: FunctionalityVerb,
        input: Record<string, unknown>,
        identity: WorkspaceScopedIdentity,
        sessionId: number,
        caller: FunctionalityCaller,
        options: FunctionalityInvocationOptions,
        signal: AbortSignal,
    ): Promise<FunctionalityInvocation> {
        const laneKey = `${this.#key(identity.workspaceId, adapter.family)}:${sessionId}`;
        if (verb === "list") {
            const { scope: _scope, ...listQuery } = input;
            return this.#trackAdmission(
                identity.workspaceId,
                this.#serialize(laneKey, async () => {
                    signal.throwIfAborted();
                    const effective = await this.resolveSessionSelection(adapter.family, identity.workspaceId, sessionId);
                    const resident = this.#families.get(this.#key(identity.workspaceId, adapter.family));
                    const projections = await this.#projectDefinitions(adapter, identity, resident, effective);
                    return { status: 200, body: filterAndPageList(adapter, projections, listQuery) };
                }),
            );
        }
        if (verb !== "enable" && verb !== "disable" && verb !== "remove") {
            throw failure(
                adapter.family,
                "verb-unsupported-at-scope",
                400,
                `'${verb}' is not supported at session scope on '${adapter.family}'.`,
                { retryable: false },
            );
        }
        const effectiveCaller: FunctionalityCaller =
            caller === "action" || identity.writer === "client" || identity.writer === "_plurnk"
                ? "action"
                : "operation";
        const persisted = await this.#trackAdmission(
            identity.workspaceId,
            this.#serialize(laneKey, async () => {
                signal.throwIfAborted();
                const resident = this.#families.get(this.#key(identity.workspaceId, adapter.family));
                const workspaceState = resident?.state ?? await this.#loadState(adapter, identity.workspaceId);
                const [workspaceEffective, personaTokens, sessionState] = await Promise.all([
                    this.#effective(adapter, { workspaceId: identity.workspaceId, scope: "workspace" }, workspaceState),
                    this.#host.readSessionPersonaTokens?.(identity.workspaceId, sessionId, adapter.family) ?? Promise.resolve(undefined),
                    this.#loadSessionState(adapter, sessionId),
                ]);
                const effective = FunctionalityState.evaluateSessionSelection(
                    workspaceEffective,
                    personaTokens,
                    sessionState,
                    adapter.family,
                );
                const alias = FunctionalityState.selected(adapter, input);
                const current = effective.get(alias);
                const workspaceDef = workspaceEffective.get(alias);
                if (current === undefined || workspaceDef === undefined) {
                    throw failure(adapter.family, "alias-unknown", 404, `'${alias}' is not available to this session.`, { alias, retryable: false });
                }
                assertNotDisabledAbove(adapter.family, alias, current, "this session", effectiveCaller);
                if (effectiveCaller === "operation" && adapter.assertOperationAllowed !== undefined) {
                    await adapter.assertOperationAllowed(verb, alias, current, identity);
                }
                if ((effectiveCaller === "action" || identity.isAdmin === false) && adapter.assertActionAllowed !== undefined) {
                    await adapter.assertActionAllowed(verb, alias, current, identity);
                }
                const nextDefinitions: Record<string, FamilyState["definitions"][string]> = { ...sessionState.definitions };
                let removed = false;
                if (verb === "remove") {
                    if (sessionState.definitions[alias] === undefined) {
                        throw failure(
                            adapter.family,
                            "alias-workspace-owned",
                            409,
                            `'${alias}' has no session override in this session; remove it in workspace scope or disable it here.`,
                            { alias, retryable: false },
                        );
                    }
                    delete nextDefinitions[alias];
                    removed = true;
                } else {
                    const nextEnabled = verb === "enable";
                    const nextDisabledBy = !nextEnabled && effectiveCaller === "operation" ? { disabledBy: "model" as const } : {};
                    nextDefinitions[alias] = {
                        origin: workspaceDef.origin,
                        enabled: nextEnabled,
                        ...nextDisabledBy,
                    };
                }
                const nextState: FamilyState = { version: STATE_VERSION, definitions: nextDefinitions };
                signal.throwIfAborted();
                await this.#host.replaceSessionModuleState(sessionId, adapter.namespaceOwner, FunctionalityState.persisted(nextState));
                return {
                    alias,
                    removed,
                    workspaceOptIn: !workspaceDef.enabled && workspaceDef.posture === "opt-in",
                    wasResidentPrepared: resident?.enabled.has(alias) === true,
                };
            }),
        );

        const residentBefore = this.#families.get(this.#key(identity.workspaceId, adapter.family));
        if (residentBefore !== undefined && persisted.workspaceOptIn) {
            const doRefresh = () => this.refresh(adapter.family, { workspaceId: identity.workspaceId }, {
                gate: caller === "operation" ? "wait" : "try",
                ifChanged: true,
            });
            try {
                if (caller === "operation" && usesExclusiveWorkspaceGate(adapter) && !persisted.wasResidentPrepared && verb === "enable") {
                    await this.#host.atWorkspaceBoundary(identity.workspaceId, doRefresh);
                } else {
                    await doRefresh();
                }
            } catch (cause) {
                if (!(cause instanceof OperationFailureError && cause.result.status === 409 && caller === "action")) {
                    throw cause;
                }
            }
        }

        const effectiveAfter = await this.resolveSessionSelection(adapter.family, identity.workspaceId, sessionId);
        const residentAfter = this.#families.get(this.#key(identity.workspaceId, adapter.family));
        const projections = await this.#projectDefinitions(adapter, identity, residentAfter, effectiveAfter);
        const matched = projections.find((item) => item.alias === persisted.alias);
        const authorization = matched?.state === "authorization-required";
        if (caller === "operation" && authorization) {
            options?.onAuthorizationRequired?.([persisted.alias]);
        }
        const status = authorization ? 202 : 200;
        const body = Validator.assertFunctionalityMutationResult({
            status,
            family: adapter.family,
            alias: persisted.alias,
            ...(matched === undefined ? {} : { definition: matched }),
            ...(persisted.removed ? { removed: true } : {}),
        });
        this.#host.functionalityChanged?.(identity.workspaceId, sessionId, adapter.family);
        return { status: body.status, body };
    }

    // The enabled definitions a workspace publication of `state` prepares. A session-scoped family's
    // workspace publication carries only its manager: what is enabled is decided per Session, at each
    // verb and each spawn ({§functionality-coordinator}). For a `selectionScopes: ["session"]` family
    // (`skills`, `mcp`), workspace preparation unions workspace-active definitions (A_W) with opt-in
    // definitions demanded by at least one unarchived model session in the workspace (D_W).
    async #publishable(adapter: HostFunctionalityAdapter, identity: WorkspaceCapabilityIdentity, state: FamilyState): Promise<Map<string, FunctionalityPreparedDefinition>> {
        if (!scopesOf(adapter).includes("workspace")) return new Map();
        const workspaceEffective = await this.#effective(adapter, { ...identity, scope: "workspace" }, state);
        const enabled = FunctionalityState.enabled(workspaceEffective);
        if (selectionScopesOf(adapter).includes("session") && this.#host.listWorkspaceDemandedOptInAliases !== undefined) {
            const optInDefinitions = new Map<string, EffectiveDefinition>();
            for (const [alias, definition] of workspaceEffective) {
                if (!definition.enabled && definition.posture === "opt-in") {
                    optInDefinitions.set(alias, definition);
                }
            }
            if (optInDefinitions.size > 0) {
                const demanded = await this.#host.listWorkspaceDemandedOptInAliases(
                    identity.workspaceId,
                    adapter.family,
                    adapter.namespaceOwner,
                    optInDefinitions,
                );
                for (const alias of demanded) {
                    const definition = optInDefinitions.get(alias);
                    if (definition !== undefined && !enabled.has(alias)) {
                        enabled.set(alias, structuredClone(FunctionalityState.binding(definition)));
                    }
                }
            }
        }
        return enabled;
    }

    // {§functionality-coordinator} — prepare, publish runtimes and state in one
    // host replacement, then commit; on any failure abort and keep the previous
    // snapshot authoritative. An execution stream stays pending until its
    // workspace publication completes; it never acknowledges a future commit.
    preparationStatus(workspaceId: number): readonly FunctionalityPreparationActivity[] {
        return [...(this.#preparations.get(workspaceId)?.values() ?? [])].map((activity) => ({ ...activity }));
    }

    async #publish(
        adapter: HostFunctionalityAdapter,
        identity: WorkspaceCapabilityIdentity,
        nextState: FamilyState,
        options: {
            readonly failure: "publish-unavailable" | "reject";
            readonly configurationFailure: "contain" | "reject";
            readonly retain: () => () => void;
            readonly forceAlias?: string | null;
            readonly admissions?: readonly FunctionalityAdmission[];
            readonly signal?: AbortSignal;
            readonly ifChanged?: boolean;
        },
    ): Promise<{ outcomes: ReadonlyMap<string, FunctionalityOutcome> }> {
        (options.signal ?? this.#host.signal).throwIfAborted();
        const { workspaceId } = identity;
        const current = this.#preparations.get(workspaceId) ?? new Map<string, FunctionalityPreparationActivity>();
        this.#preparations.set(workspaceId, current);
        const forget = (): void => {
            for (const [key, activity] of current) if (activity.family === adapter.family) current.delete(key);
        };
        // {§functionality-inspection} — one activity for the family, or one per alias it reports
        // preparing, each keeping the time its alias began.
        const report = (aliases: readonly string[], phase: FunctionalityPreparationActivity["phase"]): void => {
            const now = new Date().toISOString();
            const began = new Map([...current.values()]
                .filter((activity) => activity.family === adapter.family && activity.alias !== null)
                .map((activity) => [activity.alias, activity.since]));
            forget();
            if (aliases.length === 0) current.set(adapter.family, { family: adapter.family, alias: null, phase, since: now });
            for (const alias of aliases) {
                current.set(`${adapter.family}/${alias}`, { family: adapter.family, alias, phase, since: began.get(alias) ?? now });
            }
            this.#host.preparationChanged(workspaceId, this.preparationStatus(workspaceId));
        };
        report([], "preparing");
        try {
            return await this.#publishPrepared(adapter, identity, nextState, options, report);
        } finally {
            forget();
            if (current.size === 0) this.#preparations.delete(workspaceId);
            this.#host.preparationChanged(workspaceId, this.preparationStatus(workspaceId));
        }
    }

    async #publishPrepared(
        adapter: HostFunctionalityAdapter,
        identity: WorkspaceCapabilityIdentity,
        nextState: FamilyState,
        options: {
            readonly failure: "publish-unavailable" | "reject";
            readonly configurationFailure: "contain" | "reject";
            readonly retain: () => () => void;
            readonly forceAlias?: string | null;
            readonly admissions?: readonly FunctionalityAdmission[];
            readonly signal?: AbortSignal;
            readonly ifChanged?: boolean;
        },
        report: (aliases: readonly string[], phase: FunctionalityPreparationActivity["phase"]) => void,
    ): Promise<{ outcomes: ReadonlyMap<string, FunctionalityOutcome> }> {
        const key = this.#key(identity.workspaceId, adapter.family);
        const signal = options.signal ?? this.#host.signal;
        const previous = this.#families.get(key)?.prepared ?? null;
        let enabled = new Map<string, FunctionalityPreparedDefinition>();
        let prepared: FunctionalityPrepared<RuntimeRegistration> | null = null;
        let configurationFailure: WorkspaceFamily["configurationFailure"] = null;
        let phase: "resolution" | "preparation" = "resolution";
        try {
            enabled = await this.#publishable(adapter, identity, nextState);
            phase = "preparation";
            prepared = await this.#prepare(adapter, {
                workspaceId: identity.workspaceId,
                enabled,
                previous: previous?.snapshot ?? null,
                failure: options.failure,
                admissions: options.admissions ?? [],
                progress: (aliases) => {
                    signal.throwIfAborted();
                    for (const alias of aliases) {
                        if (!enabled.has(alias)) throw new Error(`${adapter.family} reported preparation of unknown alias '${alias}'.`);
                    }
                    report(aliases, "preparing");
                },
                retain: options.retain,
                ...(options.forceAlias ? { force: options.forceAlias } : {}),
            }, signal);
        } catch (cause) {
            if (!(cause instanceof ConfigurationError) || options.configurationFailure === "reject") throw cause;
            configurationFailure = { phase, error: cause };
            enabled = new Map();
        }
        let runtimes: RuntimeRegistration[];
        let schemes: NonNullable<WorkspaceCapabilityReplacement["schemes"]>;
        let documentBody: string;
        try {
            signal.throwIfAborted();
            report([], "publishing");
            if (prepared !== null) FunctionalityState.checkOutcomes(adapter, enabled, prepared);
            for (const runtime of prepared?.runtimes ?? []) {
                if (runtime.namespaceOwner !== adapter.namespaceOwner) {
                    throw new Error(`${adapter.family} prepared a runtime owned by '${runtime.namespaceOwner}' instead of '${adapter.namespaceOwner}'.`);
                }
            }
            documentBody = await this.#documentBody(adapter);
            runtimes = [...(prepared?.runtimes ?? [])];
            if (!usesExclusiveWorkspaceGate(adapter) && (runtimes.length > 0 || (prepared?.documents.length ?? 0) > 0)) {
                throw new Error(`${adapter.family} declares workspaceGate: "none", yet its preparation published runtimes or documents.`);
            }
            schemes = adapter.scheme === undefined || configurationFailure !== null
                ? []
                : [{ name: adapter.family, facet: adapter.scheme, ...(adapter.traits === undefined ? {} : { traits: adapter.traits }) }];
        } catch (cause) {
            return Functionality.#abort(prepared, cause);
        }
        const previousSlot = this.#families.get(key);
        const commit = async (): Promise<void> => {
            const before = this.#families.get(key);
            try {
                signal.throwIfAborted();
                await this.#host.replaceWorkspaceCapabilities({
                    workspaceId: identity.workspaceId,
                    namespaceOwner: adapter.namespaceOwner,
                    state: FunctionalityState.persisted(nextState),
                    runtimes,
                    ...(schemes.length === 0 ? {} : { schemes }),
                }, {
                    gate: "none",
                    // {§functionality-coordinator} — the view and the adapter's candidate go live in one instant.
                    publish: () => {
                        this.#families.set(key, { state: nextState, prepared, enabled, configurationFailure, documentBody });
                        const undo = prepared?.publish();
                        return () => {
                            undo?.();
                            if (before === undefined) this.#families.delete(key);
                            else this.#families.set(key, before);
                        };
                    },
                });
            } catch (cause) {
                return Functionality.#abort(prepared, cause);
            }
            if (prepared !== null) await prepared.commit();
            else if (previous !== null) await adapter.teardown(previous.snapshot, identity);
        };
        await commit();
        const outcomes = prepared?.outcomes ?? new Map();
        const authorizedAliases = previousSlot?.prepared == null
            ? []
            : [...outcomes.entries()]
                .filter(([alias, outcome]) =>
                    outcome.state === "active"
                    && previousSlot.prepared?.outcomes.get(alias)?.state === "authorization-required")
                .map(([alias]) => alias);
        if (authorizedAliases.length > 0) {
            await this.#host.authorizationCompleted?.(identity.workspaceId, adapter.family, authorizedAliases);
        }
        const unchangedFailure =
            previousSlot?.configurationFailure != null &&
            configurationFailure !== null &&
            previousSlot.configurationFailure.phase === configurationFailure.phase &&
            previousSlot.configurationFailure.error.message === configurationFailure.error.message;
        const unchangedIfChangedProbe =
            options.ifChanged === true &&
            previousSlot !== undefined &&
            previousSlot.configurationFailure === null &&
            configurationFailure === null &&
            FunctionalityState.sameDefinitions(enabled, previousSlot.enabled) &&
            outcomes.size === (previousSlot.prepared?.outcomes.size ?? 0) &&
            [...outcomes.entries()].every(([alias, outcome]) => {
                const prevOutcome = previousSlot.prepared?.outcomes.get(alias);
                if (prevOutcome === undefined || prevOutcome.state !== outcome.state) return false;
                return outcome.state === "unavailable" || isDeepStrictEqual(prevOutcome, outcome);
            });
        if (previousSlot !== undefined && !unchangedFailure && !unchangedIfChangedProbe) {
            this.#host.functionalityChanged?.(identity.workspaceId, null, adapter.family);
            if (
                adapter.family === "mcp"
                && this.#families.has(this.#key(identity.workspaceId, "skills"))
            ) {
                await this.refresh("skills", identity, { gate: "none", ifChanged: true });
            }
        }
        return { outcomes };
    }

    // {§functionality-adapter} Join the adapter; abort a returned candidate before publication.
    async #prepare(adapter: HostFunctionalityAdapter, preparation: Omit<FunctionalityPreparation, "signal">, signal = this.#host.signal): Promise<FunctionalityPrepared<RuntimeRegistration>> {
        signal.throwIfAborted();
        const prepared = await adapter.prepare({ ...preparation, signal });
        try { signal.throwIfAborted(); }
        catch (cause) { return Functionality.#abort(prepared, cause); }
        return prepared;
    }

    static async #abort(prepared: FunctionalityPrepared<RuntimeRegistration> | null, cause: unknown): Promise<never> {
        try { await prepared?.abort(); }
        catch (abortCause) { throw new AggregateError([cause, abortCause], "Functionality publication and candidate cleanup failed"); }
        throw cause;
    }
}
