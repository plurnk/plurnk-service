// The daemon's modules: the first-party modules the service composes and any explicit registrations,
// their HTTP mount claims, their setup/start/stop/close phases, and the actions they register. Split out
// of Daemon, which keeps the delegating seam entry points and the boot sequence that runs each phase.
import type { DaemonModule, HttpModuleSurface, ModuleActionContext, ModuleActionDescriptor, ModuleActionRegistration, StartedModule } from "@plurnk/plurnk-modules";
import type { ApplicationPort, HttpRouteHandler, HttpUpgradeHandler } from "@plurnk/plurnk-contracts/port";
import { Validator } from "@plurnk/plurnk-contracts";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import type { Db } from "../sql/Db.ts";
import type WorkspaceGate from "../session/WorkspaceGate.ts";
import ClientInput from "./client-input.ts";
import type ConfigurationDiagnostics from "./ConfigurationDiagnostics.ts";
import { daemonFailure } from "./daemon-results.ts";
import HttpListener from "./HttpListener.ts";
import type { HostSetupSeam } from "./ModuleHost.ts";
import ServiceModules from "./ServiceModules.ts";
import type { WorkspaceCapabilityRelease } from "./WorkspaceCapabilities.ts";
import type WorkspaceResidency from "./WorkspaceResidency.ts";

// {§module-lifecycle} — a registered module and its owner, the package it came from.
interface RegisteredModule {
    readonly module: DaemonModule<HostSetupSeam>;
    readonly owner: string;
}

export default class DaemonModules {
    readonly #db: Db;
    readonly #http: HttpListener | null;
    readonly #configuration: ConfigurationDiagnostics;
    readonly #residency: WorkspaceResidency;
    readonly #workspaceGate: WorkspaceGate;
    readonly #syncEnvironment: (() => void) | undefined;
    readonly #discoveryCwd: string | undefined;
    #modules: RegisteredModule[] = [];
    // {§module-contract} — each claimed prefix's owner, validated HTTP surfaces, and the claims mounted at start.
    readonly #mountClaims = new Map<string, string>();
    readonly #surfaceClaims = new Map<string, { readonly owner: string; readonly surface: HttpModuleSurface }>();
    readonly #mounted = new Set<string>();
    #lifetimes: StartedModule[] = [];
    readonly #actions = new Map<string, ModuleActionRegistration>();

    constructor({ db, http, configuration, residency, workspaceGate, syncEnvironment, discoveryCwd }: {
        db: Db;
        http: HttpListener | null;
        configuration: ConfigurationDiagnostics;
        residency: WorkspaceResidency;
        workspaceGate: WorkspaceGate;
        syncEnvironment?: () => void;
        discoveryCwd?: string;
    }) {
        this.#db = db;
        this.#http = http;
        this.#configuration = configuration;
        this.#residency = residency;
        this.#workspaceGate = workspaceGate;
        this.#syncEnvironment = syncEnvironment;
        this.#discoveryCwd = discoveryCwd;
    }

    // {§module-lifecycle} — `owner` is the module's package name; diagnostics name it.
    register(module: DaemonModule<HostSetupSeam>, owner: string): void {
        this.#modules.push({ module, owner });
    }

    // {§module-lifecycle} First-party modules compose beside explicit registrations; a daemon without a
    // listener leaves out every module that mounts and says so; what a module contained is its diagnostic;
    // every prefix is claimed; then each module sets up against the seam.
    async setup(seam: HostSetupSeam): Promise<void> {
        const composed = await ServiceModules.compose({
            registered: new Set(this.#modules.map(({ owner }) => owner)),
            ...(this.#discoveryCwd === undefined ? {} : { cwd: this.#discoveryCwd }),
        });
        for (const { owner, cause } of composed.configurationErrors) this.#configuration.record(owner, cause);
        for (const { module, owner } of composed.modules) {
            this.#modules.push({ module, owner });
        }
        // {§module-contract} — a daemon without a listener has nothing to serve a mount on: it
        // leaves out every module that declares one, and says so.
        if (this.#http === null) {
            this.#modules = this.#modules.filter(({ module, owner }) => {
                const mounts = module.mounts ?? [];
                if (mounts.length === 0) return true;
                this.#configuration.leftOut(`module:${owner}`, `module '${owner}' mounts ${mounts.map((prefix) => `'${prefix}'`).join(", ")} and this daemon has no HTTP listener: left out`);
                return false;
            });
        }
        // {§module-contract} — what a module contained is its own configuration diagnostic.
        for (const { module, owner } of this.#modules) {
            for (const { key, message } of module.contained ?? []) this.#configuration.record(`module:${owner}`, new ConfigurationError(key, message));
        }
        this.#claimMounts();
        for (const { module } of this.#modules) {
            if (module.reload !== undefined || module.stop !== undefined || module.close !== undefined || module.quiescence !== undefined) {
                this.#lifetimes.push(module);
            }
            await module.setup?.(seam);
        }
    }

    // {§module-lifecycle} — modules start only after capability publication and durable lifecycle recovery; a
    // start that returns a lifetime joins the ones setup recorded.
    async start(seam: ApplicationPort): Promise<void> {
        for (const { module } of this.#modules) {
            const started = await module.start?.(seam);
            if (started !== undefined && !this.#lifetimes.includes(started)) {
                this.#lifetimes.push(started);
            }
        }
    }

    // {§module-contract} — every prefix and user-facing HTTP surface is claimed before any module
    // sets up: one owner per prefix and surface id, and every surface path must fall under one of
    // that same module's claimed mounts.
    #claimMounts(): void {
        for (const { module, owner } of this.#modules) {
            const mounts = module.mounts ?? [];
            for (const prefix of mounts) {
                if (!HttpListener.isPrefix(prefix)) {
                    throw new Error(`module '${owner}' declares HTTP mount '${prefix}', which is not an absolute pathname prefix`);
                }
                const holder = this.#mountClaims.get(prefix);
                if (holder !== undefined) throw new Error(`HTTP mount '${prefix}' is claimed by both '${holder}' and '${owner}'`);
                this.#mountClaims.set(prefix, owner);
            }
            for (const rawSurface of module.surfaces ?? []) {
                let surface: HttpModuleSurface;
                try {
                    surface = Validator.assertHttpModuleSurface(rawSurface);
                } catch (cause) {
                    throw new Error(
                        `module '${owner}' declares an invalid HTTP surface: ${cause instanceof Error ? cause.message : String(cause)}`,
                        { cause },
                    );
                }
                const covered = mounts.some(
                    (prefix) => prefix === "/" || surface.path === prefix || surface.path.startsWith(`${prefix}/`),
                );
                if (!covered) {
                    throw new Error(
                        `module '${owner}' declares HTTP surface '${surface.id}' at '${surface.path}', which is not covered by its claimed mounts`,
                    );
                }
                const holder = this.#surfaceClaims.get(surface.id);
                if (holder !== undefined) {
                    throw new Error(`HTTP surface '${surface.id}' is claimed by both '${holder.owner}' and '${owner}'`);
                }
                this.#surfaceClaims.set(surface.id, { owner, surface });
            }
        }
    }

    listSurfaces(): readonly HttpModuleSurface[] {
        return [...this.#surfaceClaims.values()]
            .map(({ surface }) => surface)
            .toSorted((left, right) => left.id.localeCompare(right.id));
    }

    // {§module-contract} — the listener is admitted once every module has started and every
    // claim is mounted, so readiness never depends on registration order.
    admitMounts(): void {
        if (this.#http === null) return;
        for (const [prefix, owner] of this.#mountClaims) {
            if (!this.#mounted.has(prefix)) throw new Error(`module '${owner}' claimed HTTP mount '${prefix}' but did not mount it at start`);
        }
        this.#http.admit();
    }

    // {§http-host} — exterior adapters mount on the daemon's one listener at start(); the
    // daemon never opens a second transport, and a daemon without a listener says so.
    registerHttpRoute(prefix: string, handler: HttpRouteHandler): void {
        if (this.#http === null) throw new Error(`registerHttpRoute: this daemon has no HTTP listener to mount '${prefix}' on`);
        // {§module-contract} — a module mounts exactly what it claimed.
        if (!this.#mountClaims.has(prefix)) throw new Error(`registerHttpRoute: no module declared '${prefix}' among its mounts`);
        this.#http.registerHttpRoute(prefix, (req, res) => {
            this.#syncEnvironment?.();
            return handler(req, res);
        });
        this.#mounted.add(prefix);
    }

    registerHttpUpgrade(prefix: string, handler: HttpUpgradeHandler): void {
        if (this.#http === null) throw new Error(`registerHttpUpgrade: this daemon has no HTTP listener to mount '${prefix}' on`);
        // {§module-contract} — a module mounts exactly what it claimed.
        if (!this.#mountClaims.has(prefix)) throw new Error(`registerHttpUpgrade: no module declared '${prefix}' among its mounts`);
        this.#http.registerHttpUpgrade(prefix, handler);
        this.#mounted.add(prefix);
    }

    httpAddress(): { readonly host: string; readonly port: number } {
        if (this.#http === null) throw new Error("httpAddress: this daemon has no HTTP listener");
        return this.#http.httpAddress();
    }

    registerAction(registration: ModuleActionRegistration): void {
        const { name, scope, inputSchema, outputSchema, handler } = registration;
        if (name.length === 0) throw new Error("registerModuleAction: action name must not be empty");
        if (scope !== "daemon" && scope !== "workspace" && scope !== "session") {
            throw new Error(`module action '${name}' has invalid scope '${String(scope)}'`);
        }
        if (inputSchema === null || typeof inputSchema !== "object" || Array.isArray(inputSchema)) {
            throw new Error(`module action '${name}' has no input schema`);
        }
        if (outputSchema === null || typeof outputSchema !== "object" || Array.isArray(outputSchema)) {
            throw new Error(`module action '${name}' has no output schema`);
        }
        for (const [role, schema] of [["input", inputSchema], ["output", outputSchema]] as const) {
            try {
                Validator.validateJsonSchemaInstance(schema, {});
            } catch (cause) {
                throw new Error(`module action '${name}' has an invalid ${role} schema`, { cause });
            }
        }
        if (typeof handler !== "function") throw new Error(`module action '${name}' has no handler`);
        if (registration.residency !== "required" && registration.residency !== "none") {
            throw new Error(`module action '${name}' must declare its residency requirement`);
        }
        if (scope === "daemon" && registration.residency !== "none") {
            throw new Error(`daemon module action '${name}' cannot require workspace residency`);
        }
        if (this.#actions.has(name)) throw new Error(`module action '${name}' is already registered`);
        this.#actions.set(name, registration);
    }

    listActions(): ModuleActionDescriptor[] {
        return [...this.#actions.values()]
            .map(({ name, scope, inputSchema, outputSchema }) => ({
                name,
                scope,
                inputSchema,
                outputSchema }))
            .toSorted((left, right) => left.name.localeCompare(right.name));
    }

    async invokeAction(
        name: string,
        params: Readonly<Record<string, unknown>>,
        context: ModuleActionContext,
    ): Promise<unknown> {
        const registration = this.#actions.get(name);
        if (registration === undefined) throw new Error(`module action '${name}' is not registered`);
        if (registration.scope !== context.scope) {
            throw new Error(
                `module action '${name}' requires ${registration.scope} context, not ${context.scope}`,
            );
        }
        let releaseCapabilities: WorkspaceCapabilityRelease | undefined;
        if (context.scope === "session") {
            const workspaceId = ClientInput.assertId(`module action '${name}'`, "workspaceId", context.workspaceId);
            const sessionId = ClientInput.assertId(`module action '${name}'`, "sessionId", context.sessionId);
            const session = await this.#db.envelope_get_session_by_id.get<{ workspace_id: number }>({ id: sessionId });
            if (session === undefined || session.workspace_id !== workspaceId) {
                throw daemonFailure(
                    "daemon:module-action",
                    "session-not-found",
                    404,
                    `Session ${sessionId} does not exist in workspace ${workspaceId}.`,
                    { workspaceId, sessionId, retryable: false },
                );
            }
        }
        if (registration.residency === "required" && context.scope !== "daemon") {
            releaseCapabilities = await this.#residency.acquire(context.workspaceId);
        } else if (context.scope === "workspace") {
            await this.#residency.identity(context.workspaceId);
        }
        try {
            if (registration.residency === "required" && context.scope === "session") {
                const release = await this.#workspaceGate.acquireTurn(context.workspaceId, context.sessionId);
                try {
                    await this.#residency.reconcile(context.workspaceId);
                } finally {
                    release();
                }
            }
            return await registration.handler(params, context);
        } finally {
            releaseCapabilities?.();
        }
    }

    // {§module-contract} — notify started modules of an explicit configuration reload before
    // `xyz.plurnk.config.changed` is broadcast to Watch subscribers.
    async reload(): Promise<void> {
        const results = await Promise.allSettled(
            this.#lifetimes.map((lifetime) => Promise.resolve().then(() => lifetime.reload?.())),
        );
        for (const result of results) {
            if (result.status === "rejected") {
                console.error("module reload failed:", result.reason instanceof Error ? result.reason.message : String(result.reason));
            }
        }
    }

    // {§service-quiescence} — aggregate blockers and earliest armed wake across started modules.
    async quiescence(): Promise<{ readonly blockers: readonly string[]; readonly nextWakeAt: string | null }> {
        const blockers = new Set<string>();
        let earliestMs = Number.POSITIVE_INFINITY;
        let nextWakeAt: string | null = null;
        const snapshots = await Promise.all(
            this.#lifetimes.map(async (lifetime) => lifetime.quiescence?.()),
        );
        for (const snapshot of snapshots) {
            if (snapshot === undefined) continue;
            for (const blocker of snapshot.blockers ?? []) {
                if (blocker.length > 0) blockers.add(blocker);
            }
            if (typeof snapshot.nextWakeAt === "string" && snapshot.nextWakeAt.length > 0) {
                const ms = Date.parse(snapshot.nextWakeAt);
                if (!Number.isNaN(ms) && ms < earliestMs) {
                    earliestMs = ms;
                    nextWakeAt = snapshot.nextWakeAt;
                }
            }
        }
        return {
            blockers: [...blockers].toSorted(),
            nextWakeAt,
        };
    }

    // {§module-shutdown-order} The lifetimes in reverse order, taken once: each phase runs them all and reports every
    // failure together.
    beginStop(): { stop: () => Promise<void>; close: () => Promise<void> } {
        const modules = this.#lifetimes.toReversed();
        this.#lifetimes = [];
        const phase = async (name: "stop" | "close"): Promise<void> => {
            const results = await Promise.allSettled(modules.map((module) => Promise.resolve().then(() => module[name]?.())));
            const errors = results.filter((result): result is PromiseRejectedResult => result.status === "rejected").map(({ reason }) => reason);
            if (errors.length > 0) throw new AggregateError(errors, `module ${name} failed`);
        };
        return { stop: () => phase("stop"), close: () => phase("close") };
    }
}
