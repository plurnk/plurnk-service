// {§functionality-adapter} — the seam between the workspace Functionality coordinator (core) and
// a family adapter (a module). Declared once here because a module never imports core: every
// package that meets the seam imports these shapes rather than restating them (#884).
import type { ExteriorActorProfile } from "./ActorIdentity.ts";
import type { ScheduleAccessLevel } from "./Capabilities.ts";
import { isRecord } from "./guards.ts";
import { SKILL_NAME, type FunctionalityCandidate, type FunctionalityDiscoverQuery, type FunctionalityProvenance, type ProblemDetails } from "./types.ts";

export type FunctionalityOrigin = "host" | "service" | "workspace" | "session";
export type FunctionalityScope = "service" | "workspace" | "session";
export type FunctionalityPosture = "active" | "opt-in" | "disabled";

export interface FunctionalityCallerPrincipal {
    readonly subject?: string;
    readonly actor?: ExteriorActorProfile;
    readonly sessionName?: string;
    readonly scopes?: readonly string[];
    readonly isAdmin?: boolean;
    readonly scheduleAccess?: ScheduleAccessLevel;
    readonly writer?: "model" | "client" | "_plurnk";
    readonly initiatedAt?: number;
}

export interface WorkspaceCapabilityIdentity {
    readonly workspaceId: number;
}

export interface ServiceCapabilityIdentity extends FunctionalityCallerPrincipal {
    readonly scope: "service";
    readonly workspaceId?: undefined;
    readonly sessionId?: undefined;
}

// {§functionality-coordinator} — the identity a verb acts under. Daemon-wide `service` verbs name
// no workspace; workspace and session verbs name their workspace (and optional Session).
export type FunctionalityIdentity =
    | ServiceCapabilityIdentity
    | (WorkspaceCapabilityIdentity & FunctionalityCallerPrincipal & {
        readonly sessionId?: number;
        readonly scope?: "workspace" | "session";
    });

// {§functionality-adapter} — one filter/source input of the shared discovery query a family may serve
// (excluding coordinator-owned pagination controls `cursor` and `limit`).
export type FunctionalityDiscoverInput = Exclude<keyof FunctionalityDiscoverQuery, "cursor" | "limit">;

// {§client-collection-browsing} — optional structured page returned by an adapter that owns upstream
// cursor pagination (such as MCP Registry v0.1) or bounded inline preview (such as members).
export interface FunctionalityDiscoverPage {
    readonly candidates: readonly FunctionalityCandidate[];
    readonly total?: number;
    readonly nextCursor?: string;
}

// Who invoked a verb: a client action, or the model's execution ({§functionality-model-projection}).
// A family may bound the model's authority ({§tools-resource-materialization}) without a second grammar.
export type FunctionalityCaller = "action" | "operation";

// `Definition` is the definition a family's `definitionSchema` admits ({§functionality-adapter}); the
// coordinator's own view is any object.
export interface FunctionalityDefinitionSource<Definition extends object = object> {
    readonly alias: string;
    readonly definition: Definition;
}

export interface FunctionalityAdmission<Definition extends object = object> extends FunctionalityDefinitionSource<Definition> {
    // Attempt-local data carried to prepare, never persisted or used as definition identity.
    readonly preparation?: unknown;
}

// A service- or configuration-contributed definition with its default
// enabledness; a workspace's durable state may override the enabledness only.
export interface FunctionalityServiceDefinition<Definition extends object = object> extends FunctionalityDefinitionSource<Definition> {
    readonly enabled: boolean;
    readonly posture?: FunctionalityPosture;
    readonly origin?: FunctionalityOrigin;
    readonly provenance?: FunctionalityProvenance;
    // Source-specific interpretation, owned by the adapter; never persisted as a local definition.
    readonly context?: object;
}

export interface FunctionalityPreparedDefinition<Definition extends object = object> {
    readonly definition: Definition;
    readonly origin?: FunctionalityOrigin;
    readonly context?: object;
}

export type FunctionalityOutcome =
    | { readonly state: "active"; readonly detail?: object }
    | { readonly state: "unavailable"; readonly problem: ProblemDetails }
    | { readonly state: "authorization-required"; readonly authorization: { readonly url?: string } };

export interface FunctionalityDocument {
    // Relative to the Session's generated reference root; the coordinator prefixes
    // `plurnk:///`.
    readonly pathname: string;
    readonly content: string;
}

// `Definition` and `Snapshot` are the family's own ({§functionality-adapter}).
export interface FunctionalityPreparation<Definition extends object = object, Snapshot = unknown> extends WorkspaceCapabilityIdentity {
    // {§functionality-adapter} The host's lifetime; cancellation still joins cleanup.
    readonly signal: AbortSignal;
    // The enabled definitions to prepare, in alias order.
    readonly enabled: ReadonlyMap<string, FunctionalityPreparedDefinition<Definition>>;
    // The adapter's previous snapshot for this workspace, when one exists.
    readonly previous: Snapshot | null;
    // The current add or replace's admissions: one, or every definition an addressing family's add
    // names ({§functionality-replacement}); empty on refresh, activation and other verbs.
    readonly admissions: readonly FunctionalityAdmission<Definition>[];
    // Whether failures publish as unavailable outcomes (activation, model
    // mutations except replacement) or reject it (explicit client mutations and replacement).
    readonly failure: "publish-unavailable" | "reject";
    // An alias whose preparation must be retried even when its definition is
    // unchanged (re-enabling an unavailable definition).
    readonly force?: string;
    // {§functionality-inspection} Report the enabled aliases being prepared now: each stays
    // listed, with the time it began, until a later report omits it. A family that prepares one alias at
    // a time reports one. This never publishes a capability or changes its outcome.
    progress(aliases: readonly string[]): void;
    readonly retain: () => () => void;
}

// A two-phase preparation. The coordinator publishes the runtimes and state
// atomically, then calls `commit` (the adapter adopts the new snapshot and
// releases what it no longer uses) or `abort` (the adapter discards this
// attempt and the previous snapshot stays authoritative). The coordinator never
// tears down a previous snapshot itself; only deactivation calls `teardown`.
export interface FunctionalityPrepared<Runtime = never, Snapshot = unknown> {
    // {§module-workspace-residency} — the resident facet. Only a family that holds processes
    // (MCP servers) prepares runtimes; every other family publishes its manager, documents and
    // state alone, and leaves this absent. The runtime registration is the exec kind's
    // ({§executor-role}); a family that prepares runtimes names it here.
    readonly runtimes?: readonly Runtime[];
    readonly documents: readonly FunctionalityDocument[];
    readonly outcomes: ReadonlyMap<string, FunctionalityOutcome>;
    readonly snapshot: Snapshot;
    // {§functionality-coordinator} — candidate state goes live here, synchronously and without
    // I/O, inside the coordinator's registry commit; the returned undo restores the preceding
    // live state if that commit rolls back.
    publish(): (() => void) | undefined;
    // Post-publication settlement: the I/O the published state entails. Never runs for an
    // unpublished candidate.
    commit(): Promise<void>;
    // Discard an unpublished candidate and its resources.
    abort(): Promise<void>;
}

// How a capability replacement meets the workspace gate: `try` fails 409 while
// the workspace is held (an explicit client mutation), `wait` queues behind the
// holder (a Session's own accepted mutation), `none` publishes inside the gate
// context its demand already holds (activation, turn-admission refresh).
export type WorkspaceCapabilityGate = "none" | "try" | "wait";

// The coordinator's re-entry surface for one registered family: a protocol
// continuation (an OAuth completion) re-enables its alias, and a live catalog
// change republishes the unchanged state through the same publication path.
export interface FunctionalityFamilyHandle {
    invoke(
        verb: "list" | "discover" | "add" | "replace" | "enable" | "disable" | "remove",
        params: unknown,
        identity: FunctionalityIdentity,
        caller?: FunctionalityCaller,
    ): Promise<{ readonly status: number; readonly body: unknown }>;
    // Republish the resident family; `ifChanged` only when its enabled definitions differ from the ones
    // the resident publication prepared ({§functionality-inspection}).
    refresh(
        identity: WorkspaceCapabilityIdentity,
        options?: { readonly gate?: WorkspaceCapabilityGate; readonly ifChanged?: boolean },
    ): Promise<void>;
    // Republish every currently resident workspace for this family (e.g., after a daemon-wide service OAuth grant).
    refreshAll?(options?: { readonly gate?: WorkspaceCapabilityGate; readonly ifChanged?: boolean }): Promise<void>;
}

export const MCP_SERVER_ALIAS = /^[a-z][a-z0-9_-]*$/u;

export type FunctionalitySelectorFamily = "skills" | "mcp";

export type FunctionalitySelectorNormalizationResult =
    | { readonly ok: true; readonly selectors: readonly string[] }
    | {
          readonly ok: false;
          readonly reason: "builtin-plurnk" | "invalid-selector";
          readonly token: string;
      };

// {§functionality-coordinator} — deduplicates and validates ordered `*` / `!<alias>` / `<alias>`
// selector tokens for Persona `skills` and `mcp` masks. Built-in skill `plurnk` cannot be
// negated (`!plurnk`), and built-in server `plurnk` cannot be targeted (`plurnk` or `!plurnk`).
export const normalizeFunctionalitySelectors = (
    family: FunctionalitySelectorFamily,
    rawTokens: readonly string[],
): FunctionalitySelectorNormalizationResult => {
    const seen = new Set<string>();
    const selectors: string[] = [];
    for (const token of rawTokens) {
        if (token !== "*") {
            const negated = token.startsWith("!");
            const alias = negated ? token.slice(1) : token;
            if (family === "skills") {
                if (negated && alias === "plurnk") {
                    return { ok: false, reason: "builtin-plurnk", token };
                }
                if (alias.length === 0 || !SKILL_NAME.test(alias)) {
                    return { ok: false, reason: "invalid-selector", token };
                }
            } else {
                if (alias === "plurnk") {
                    return { ok: false, reason: "builtin-plurnk", token };
                }
                if (alias.length === 0 || !MCP_SERVER_ALIAS.test(alias)) {
                    return { ok: false, reason: "invalid-selector", token };
                }
            }
        }
        if (!seen.has(token)) {
            seen.add(token);
            selectors.push(token);
        }
    }
    return { ok: true, selectors };
};

export const parseFunctionalityProvenance = (raw: unknown): FunctionalityProvenance | undefined =>
    isRecord(raw) && typeof raw.kind === "string" && typeof raw.source === "string"
        ? {
              kind: raw.kind,
              source: raw.source,
              ...(typeof raw.reference === "string" ? { reference: raw.reference } : {}),
          }
        : undefined;
