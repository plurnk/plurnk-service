import type Engine from "../loop/Engine.ts";
import MembershipMaterialization from "../schemes/MembershipMaterialization.ts";
import type WorkspaceGate from "../session/WorkspaceGate.ts";
import type { Db } from "../sql/Db.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import type { RegistryEntry } from "../schemes/ExecutorRegistry.ts";
import ClientInput from "./client-input.ts";
import LoopDocs from "./loopDocs.ts";
import WorkspaceCapabilities, {
    workspaceCapabilityPolicy,
    type WorkspaceCapabilityRelease,
} from "./WorkspaceCapabilities.ts";
import type {
    WorkspaceCapabilityIdentity,
    WorkspaceCapabilityGate,
} from "@plurnk/plurnk-contracts";
import type { RuntimeRegistration } from "@plurnk/plurnk-execs";
import type {
    WorkspaceCapabilityPublication,
    WorkspaceCapabilityProvider,
    WorkspaceCapabilityReplacement,
} from "./ModuleHost.ts";

const residencyFailure = (
    code: string, status: number, detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
): OperationFailureError => new OperationFailureError(
    Results.failure("daemon:workspace-functionality", code, status, detail, {}, extensions),
);

type NormalizedRuntime = {
    tag: string;
    entry: RegistryEntry;
    scheme: RuntimeRegistration["scheme"];
};

// {§module-workspace-residency} {§module-workspace-residency}
export default class WorkspaceResidency {
    readonly #db: Db;
    readonly #engine: () => Engine;
    readonly #workspaceGate: WorkspaceGate;
    readonly #normalizeRuntime: (registration: RuntimeRegistration) => NormalizedRuntime;
    readonly #providers = new Map<string, WorkspaceCapabilityProvider>();
    readonly #activated = new Set<number>();
    readonly #capabilities: WorkspaceCapabilities;
    #published = false;

    constructor({ db, engine, workspaceGate, normalizeRuntime }: {
        db: Db;
        engine: () => Engine;
        workspaceGate: WorkspaceGate;
        normalizeRuntime: (registration: RuntimeRegistration) => NormalizedRuntime;
    }) {
        this.#db = db;
        this.#engine = engine;
        this.#workspaceGate = workspaceGate;
        this.#normalizeRuntime = normalizeRuntime;
        this.#capabilities = new WorkspaceCapabilities(workspaceCapabilityPolicy(), {
            activate: (workspaceId) => this.#activate(workspaceId),
            deactivate: (workspaceId) => this.#deactivate(workspaceId),
            report: (workspaceId, error) => {
                console.error(`Workspace ${workspaceId} Functionality cooling failed:`, error);
            },
        });
    }

    get published(): boolean { return this.#published; }
    get signal(): AbortSignal { return this.#capabilities.signal; }
    publish(): void { this.#published = true; }
    beginStop(): void { this.#capabilities.beginStop(); }
    settle(): Promise<void> { return this.#capabilities.settle(); }
    activeWorkspaceIds(): number[] { return this.#capabilities.activeWorkspaceIds(); }
    isActive(workspaceId: number): boolean { return this.#capabilities.isActive(workspaceId); }
    hasActiveTransitions(): boolean { return this.#capabilities.hasActiveTransitions(); }
    retain(workspaceId: number): WorkspaceCapabilityRelease { return this.#capabilities.retain(workspaceId); }
    evict(workspaceId: number): Promise<boolean> { return this.#capabilities.evict(workspaceId); }

    registerProvider(namespaceOwner: string, provider: WorkspaceCapabilityProvider): void {
        if (namespaceOwner.trim().length === 0) throw new Error("workspace Functionality provider requires a non-empty namespace owner");
        if (typeof provider?.activate !== "function" || typeof provider?.deactivate !== "function") {
            throw new Error("workspace Functionality provider requires activate and deactivate functions");
        }
        if (this.#providers.has(namespaceOwner)) throw new Error(`workspace Functionality provider '${namespaceOwner}' is already registered`);
        this.#providers.set(namespaceOwner, provider);
    }

    async identity(workspaceId: number): Promise<WorkspaceCapabilityIdentity> {
        const id = ClientInput.assertId("workspace Functionality", "workspaceId", workspaceId);
        const workspace = await this.#db.envelope_get_workspace.get({ id });
        if (workspace === undefined) throw residencyFailure(
            "workspace-not-found", 404, `Workspace ${id} does not exist.`,
            { workspaceId: id, retryable: false },
        );
        return { workspaceId: id };
    }

    async acquire(workspaceId: number): Promise<WorkspaceCapabilityRelease> {
        // Admission precedes the first database read; validation is part of the owned activation.
        return this.#capabilities.acquire(ClientInput.assertId("workspace Functionality", "workspaceId", workspaceId));
    }

    async #activate(workspaceId: number): Promise<void> {
        this.signal.throwIfAborted();
        const identity = await this.identity(workspaceId);
        try {
            const context = { ...identity, retain: () => this.#capabilities.retain(workspaceId) };
            for (const provider of this.#providers.values()) {
                this.signal.throwIfAborted();
                await provider.activate(context);
            }
            this.signal.throwIfAborted();
            this.#activated.add(workspaceId);
            await this.#rematerialize(workspaceId);
        } catch (cause) {
            try {
                // Activation is not yet observable, and its demand may already hold the turn gate.
                await this.#dispose(identity);
            } catch (cleanupCause) {
                throw new AggregateError([cause, cleanupCause], `Workspace ${workspaceId} Functionality activation and cleanup failed`);
            }
            throw cause;
        }
    }

    async #deactivate(workspaceId: number): Promise<boolean> {
        const gate = this.#workspaceGate.tryExclusive(workspaceId);
        if (gate === null) return false;
        try {
            await gate.acquired;
            await this.#dispose({ workspaceId });
            return true;
        } finally {
            gate.release();
        }
    }

    async #dispose(identity: WorkspaceCapabilityIdentity): Promise<void> {
        const prepared = [];
        for (const namespaceOwner of this.#providers.keys()) {
            prepared.push(await this.#engine().prepareWorkspaceRuntimes(identity.workspaceId, namespaceOwner, []));
        }
        const deactivations = await Promise.allSettled(
            [...this.#providers.values()].toReversed()
                .map((provider) => Promise.resolve().then(() => provider.deactivate(identity))),
        );
        const errors = deactivations.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
        if (errors.length > 0) throw new AggregateError(errors, `Workspace ${identity.workspaceId} Functionality provider deactivation failed`);
        for (const commit of prepared) commit();
        this.#activated.delete(identity.workspaceId);
        LoopDocs.evict(this.#db, identity.workspaceId);
        MembershipMaterialization.invalidate(this.#db, identity.workspaceId);
        await this.#db.maintenance_shrink_memory.run({});
    }

    async readModuleState(workspaceId: number, namespaceOwner: string): Promise<unknown> {
        const identity = await this.identity(workspaceId);
        if (namespaceOwner.trim().length === 0) throw new Error("workspace module state requires a non-empty namespace owner");
        const row = await this.#db.workspace_module_state_get.get<{ state: string }>({
            workspace_id: identity.workspaceId, namespace_owner: namespaceOwner,
        });
        return row === undefined ? null : JSON.parse(row.state) as unknown;
    }

    // {§module-lifecycle} — the same snapshot, owned by a session. A family declares the
    // scope its definitions belong to; the coordinator keys state by it, so origin, enabledness
    // and the service-baseline rules remain one implementation rather than one per family.
    async readSessionModuleState(sessionId: number, namespaceOwner: string): Promise<unknown> {
        if (namespaceOwner.trim().length === 0) throw new Error("session module state requires a non-empty namespace owner");
        const row = await this.#db.session_module_state_get.get<{ state: string }>({
            session_id: sessionId, namespace_owner: namespaceOwner,
        });
        return row === undefined ? null : JSON.parse(row.state) as unknown;
    }

    // The session-scoped counterpart of `replace`: state alone, no runtimes, no workspace exclusivity.
    // A Session's context changes nothing resident; the next spawn reads it ({§functionality-coordinator}).
    // The real foreign key refuses a Session that does not exist.
    async replaceSessionModuleState(sessionId: number, namespaceOwner: string, state: unknown): Promise<void> {
        if (namespaceOwner.trim().length === 0) throw new Error("session module state requires a non-empty namespace owner");
        const key = { session_id: sessionId, namespace_owner: namespaceOwner };
        if (state === null) {
            await this.#db.session_module_state_delete.run(key);
            return;
        }
        const encoded = JSON.stringify(state);
        if (encoded === undefined) throw residencyFailure(
            "state-not-json", 400, "Session module state is not JSON-serializable.",
            { namespaceOwner, retryable: false },
        );
        await this.#db.session_module_state_put.run({ ...key, state: encoded });
    }

    #canMaterialize(workspaceId: number): boolean {
        return this.#providers.size === 0 || this.#activated.has(workspaceId);
    }

    async reconcile(workspaceId: number): Promise<void> {
        if (!this.#canMaterialize(workspaceId)) return;
        await LoopDocs.materialize(this.#engine(), this.#db, workspaceId);
    }

    async #rematerialize(workspaceId: number): Promise<void> {
        if (!this.#published || !this.#canMaterialize(workspaceId)) return;
        await LoopDocs.materialize(this.#engine(), this.#db, workspaceId);
    }

    async rematerializeActive(): Promise<void> {
        for (const workspaceId of this.#capabilities.activeWorkspaceIds()) await this.#rematerialize(workspaceId);
    }

    async replace({
        workspaceId, namespaceOwner, state, runtimes, schemes = [],
    }: WorkspaceCapabilityReplacement, options: WorkspaceCapabilityPublication = {}): Promise<void> {
        await this.identity(workspaceId);
        if (namespaceOwner.trim().length === 0) throw new Error("workspace Functionality replacement requires a non-empty namespace owner");
        const encoded = state === null ? null : JSON.stringify(state);
        if (encoded === undefined) throw residencyFailure(
            "state-not-json", 400, "Workspace module state is not JSON-serializable.",
            { namespaceOwner, retryable: false },
        );
        if (encoded !== null) JSON.parse(encoded);
        const normalized = runtimes.map((registration) => {
            if (registration.namespaceOwner !== namespaceOwner) {
                throw new Error(`workspace runtime owner '${registration.namespaceOwner}' does not match '${namespaceOwner}'`);
            }
            return this.#normalizeRuntime(registration);
        });
        await this.exclusively(workspaceId, namespaceOwner, options.gate ?? "try", async () => {
            let rollbackRuntimes: (() => void) | undefined;
            let rollbackPublication: (() => void) | undefined;
            let stateChanged = false;
            const key = { workspace_id: workspaceId, namespace_owner: namespaceOwner };
            let prior: { state: string } | undefined;
            try {
                prior = await this.#db.workspace_module_state_get.get<{ state: string }>(key);
                const commitRuntimes = await this.#engine().prepareWorkspaceRuntimes(workspaceId, namespaceOwner, normalized, schemes);
                if (encoded === null) await this.#db.workspace_module_state_delete.run(key);
                else await this.#db.workspace_module_state_put.run({ ...key, state: encoded });
                stateChanged = true;
                rollbackPublication = options.publish?.();
                rollbackRuntimes = commitRuntimes();
                await this.#rematerialize(workspaceId);
            } catch (cause) {
                rollbackRuntimes?.();
                rollbackPublication?.();
                const rollbackErrors: unknown[] = [];
                if (stateChanged) {
                    try {
                        if (prior === undefined) await this.#db.workspace_module_state_delete.run(key);
                        else await this.#db.workspace_module_state_put.run({ ...key, state: prior.state });
                    } catch (rollbackCause) { rollbackErrors.push(rollbackCause); }
                    try { await this.#rematerialize(workspaceId); }
                    catch (rollbackCause) { rollbackErrors.push(rollbackCause); }
                }
                if (rollbackErrors.length > 0) {
                    throw new AggregateError([cause, ...rollbackErrors], "Workspace Functionality replacement and rollback failed");
                }
                throw cause;
            }
        });
    }

    async exclusively<T>(workspaceId: number, namespaceOwner: string, mode: WorkspaceCapabilityGate, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        await this.identity(workspaceId);
        const gate = mode === "none" ? undefined : mode === "wait"
            ? this.#workspaceGate.requestExclusive(workspaceId, signal)
            : this.#workspaceGate.tryExclusive(workspaceId);
        if (gate === null) throw residencyFailure(
            "workspace-busy", 409,
            `Workspace ${workspaceId} is running an operation or another capability change.`,
            { workspaceId, namespaceOwner, recovery: "Settle the current operation and retry the capability change.", retryable: true },
        );
        try {
            await gate?.acquired;
            signal?.throwIfAborted();
            return await run();
        } finally {
            gate?.release();
        }
    }
}
