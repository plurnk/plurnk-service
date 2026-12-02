export type WorkspaceCapabilityRelease = () => void;

export interface WorkspaceCapabilityPolicy {
    readonly warmMs: number;
    readonly warmMax: number;
}

export interface WorkspaceCapabilityCallbacks {
    readonly activate: (workspaceId: number) => Promise<void>;
    readonly deactivate: (workspaceId: number) => Promise<boolean>;
    readonly report: (workspaceId: number, error: unknown) => void;
}

type WorkspaceCapabilityPhase = "activating" | "active" | "cooling";

interface WorkspaceCapabilityState {
    readonly workspaceId: number;
    phase: WorkspaceCapabilityPhase;
    leases: number;
    transition: Promise<void> | null;
    idleOrder: number | null;
    timer: NodeJS.Timeout | null;
}

const COOLING_RETRY_MS = 5_000;

const readBound = (env: NodeJS.ProcessEnv, name: string): number => {
    const raw = env[name];
    const value = Number(raw);
    if (raw === undefined || !Number.isSafeInteger(value) || value < -1) {
        throw new Error(`${name} must be -1 or a non-negative safe integer; got ${JSON.stringify(raw)}.`);
    }
    return value;
};

export const workspaceCapabilityPolicy = (
    env: NodeJS.ProcessEnv = process.env,
): WorkspaceCapabilityPolicy => ({
    warmMs: readBound(env, "PLURNK_SERVICE_WORKSPACE_WARM_MS"),
    warmMax: readBound(env, "PLURNK_SERVICE_WORKSPACE_WARM_MAX"),
});

// {§module-workspace-residency} — one process-local owner separates durable
// workspace identity from optional Functionality residency. Leases represent
// actual work; timers and the idle LRU are availability policy, not identity.
export default class WorkspaceCapabilities {
    readonly #policy: WorkspaceCapabilityPolicy;
    readonly #activate: WorkspaceCapabilityCallbacks["activate"];
    readonly #deactivate: WorkspaceCapabilityCallbacks["deactivate"];
    readonly #report: WorkspaceCapabilityCallbacks["report"];
    readonly #states = new Map<number, WorkspaceCapabilityState>();
    #idleSequence = 0;
    readonly #lifetime = new AbortController();
    #stopping: Promise<PromiseSettledResult<void>[]> | null = null;

    constructor(
        policy: WorkspaceCapabilityPolicy,
        callbacks: WorkspaceCapabilityCallbacks,
    ) {
        this.#policy = policy;
        this.#activate = callbacks.activate;
        this.#deactivate = callbacks.deactivate;
        this.#report = callbacks.report;
    }

    get signal(): AbortSignal { return this.#lifetime.signal; }

    async acquire(workspaceId: number): Promise<WorkspaceCapabilityRelease> {
        WorkspaceCapabilities.#assertWorkspaceId(workspaceId);
        this.signal.throwIfAborted();

        for (;;) {
            const current = this.#states.get(workspaceId);
            if (current?.phase === "cooling") {
                await current.transition;
                this.signal.throwIfAborted();
                continue;
            }

            const state = current ?? this.#beginActivation(workspaceId);
            this.#cancelIdle(state);
            state.leases++;
            try {
                await state.transition;
            } catch (cause) {
                this.#release(state);
                throw cause;
            }
            if (this.signal.aborted) {
                this.#release(state);
                this.signal.throwIfAborted();
            }
            return this.#releaseOnce(state);
        }
    }

    retain(workspaceId: number): WorkspaceCapabilityRelease {
        WorkspaceCapabilities.#assertWorkspaceId(workspaceId);
        this.signal.throwIfAborted();
        const state = this.#states.get(workspaceId);
        if (state === undefined || state.phase === "cooling") {
            throw new Error(`Workspace ${workspaceId} Functionality is not resident.`);
        }
        this.#cancelIdle(state);
        state.leases++;
        return this.#releaseOnce(state);
    }

    activeWorkspaceIds(): number[] {
        return [...this.#states.values()]
            .filter(({ phase }) => phase === "active")
            .map(({ workspaceId }) => workspaceId)
            .toSorted((left, right) => left - right);
    }

    isActive(workspaceId: number): boolean {
        return this.#states.get(workspaceId)?.phase === "active";
    }

    hasActiveTransitions(): boolean {
        for (const { transition } of this.#states.values()) {
            if (transition !== null) return true;
        }
        return false;
    }

    // {§storage-quota} Immediately cool an unleased resident workspace prior to permanent deletion.
    async evict(workspaceId: number): Promise<boolean> {
        WorkspaceCapabilities.#assertWorkspaceId(workspaceId);
        const state = this.#states.get(workspaceId);
        if (state === undefined) return true;
        if (state.phase === "cooling") {
            await state.transition;
            return !this.#states.has(workspaceId);
        }
        if (state.phase === "activating") {
            await state.transition;
        }
        const current = this.#states.get(workspaceId);
        if (current === undefined) return true;
        if (current.leases > 0) return false;
        await this.#cool(current);
        return !this.#states.has(workspaceId);
    }

    beginStop(): void {
        if (this.signal.aborted) return;
        this.#lifetime.abort(new DOMException("Workspace Functionality is stopping.", "AbortError"));
        for (const state of this.#states.values()) this.#cancelIdle(state);
        // Capture before completed/failed transitions leave the residency map.
        this.#stopping = Promise.allSettled([...this.#states.values()].flatMap(({ transition }) => transition === null ? [] : [transition]));
    }

    // {§module-shutdown-order} A rejected workspace cannot short-circuit another workspace's cleanup.
    async settle(): Promise<void> {
        if (this.#stopping === null) throw new Error("Workspace Functionality settlement requires beginStop.");
        const results = await this.#stopping;
        const errors = results.flatMap((result) => result.status === "rejected" && result.reason !== this.signal.reason ? [result.reason] : []);
        if (errors.length > 0) throw new AggregateError(errors, "Workspace Functionality shutdown failed");
    }

    static #assertWorkspaceId(workspaceId: number): void {
        if (!Number.isSafeInteger(workspaceId) || workspaceId < 1) {
            throw new Error("Workspace Functionality residency requires a positive workspace id.");
        }
    }

    #beginActivation(workspaceId: number): WorkspaceCapabilityState {
        const state: WorkspaceCapabilityState = {
            workspaceId,
            phase: "activating",
            leases: 0,
            transition: null,
            idleOrder: null,
            timer: null,
        };
        this.#states.set(workspaceId, state);
        state.transition = Promise.resolve()
            .then(() => this.#activate(workspaceId))
            .then(() => {
                if (this.#states.get(workspaceId) !== state) return;
                state.phase = "active";
                state.transition = null;
                if (state.leases === 0) this.#markIdle(state);
            })
            .catch((cause: unknown) => {
                if (this.#states.get(workspaceId) === state) {
                    this.#cancelIdle(state);
                    this.#states.delete(workspaceId);
                }
                throw cause;
            });
        return state;
    }

    #releaseOnce(state: WorkspaceCapabilityState): WorkspaceCapabilityRelease {
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.#release(state);
        };
    }

    #release(state: WorkspaceCapabilityState): void {
        if (state.leases === 0) return;
        state.leases--;
        if (
            state.leases === 0
            && state.phase === "active"
            && this.#states.get(state.workspaceId) === state
            && !this.signal.aborted
        ) {
            this.#markIdle(state);
        }
    }

    #markIdle(state: WorkspaceCapabilityState): void {
        if (state.phase !== "active" || state.leases !== 0 || this.signal.aborted) return;
        this.#cancelIdle(state);
        state.idleOrder = ++this.#idleSequence;
        this.#scheduleCooling(state, this.#policy.warmMs);
        this.#enforceWarmMaximum();
    }

    // {§operator-config-workspace-settings} — negative never cools by time, zero cools at once, otherwise after the delay.
    #scheduleCooling(state: WorkspaceCapabilityState, delayMs: number): void {
        if (delayMs < 0 || state.phase !== "active" || state.leases !== 0 || this.signal.aborted) return;
        if (delayMs === 0) {
            queueMicrotask(() => { void this.#cool(state); });
            return;
        }
        state.timer = setTimeout(() => {
            state.timer = null;
            void this.#cool(state);
        }, delayMs);
        state.timer.unref();
    }

    #enforceWarmMaximum(): void {
        if (this.#policy.warmMax < 0 || this.signal.aborted) return;
        const idle = [...this.#states.values()]
            .filter((state) => state.phase === "active" && state.leases === 0)
            .toSorted((left, right) => (left.idleOrder ?? 0) - (right.idleOrder ?? 0));
        for (const state of idle.slice(0, Math.max(0, idle.length - this.#policy.warmMax))) {
            void this.#cool(state);
        }
    }

    async #cool(state: WorkspaceCapabilityState): Promise<void> {
        if (
            this.signal.aborted
            || state.phase !== "active"
            || state.leases !== 0
            || this.#states.get(state.workspaceId) !== state
        ) return;
        this.#cancelIdle(state);
        state.phase = "cooling";
        const transition = Promise.resolve()
            .then(() => this.#deactivate(state.workspaceId))
            .then((cooled) => {
                if (this.#states.get(state.workspaceId) !== state) return;
                if (cooled) {
                    this.#states.delete(state.workspaceId);
                    return;
                }
                state.phase = "active";
                state.transition = null;
                state.idleOrder = ++this.#idleSequence;
                this.#scheduleCooling(state, COOLING_RETRY_MS);
            })
            .catch((cause: unknown) => {
                if (this.#states.get(state.workspaceId) !== state) return;
                state.phase = "active";
                state.transition = null;
                state.idleOrder = ++this.#idleSequence;
                this.#scheduleCooling(state, COOLING_RETRY_MS);
                throw cause;
            });
        state.transition = transition;
        try { await transition; }
        catch (cause) {
            // During stop the captured transition reports through the shutdown aggregate.
            if (!this.signal.aborted) this.#report(state.workspaceId, cause);
        }
    }

    #cancelIdle(state: WorkspaceCapabilityState): void {
        if (state.timer !== null) clearTimeout(state.timer);
        state.timer = null;
        state.idleOrder = null;
    }
}
