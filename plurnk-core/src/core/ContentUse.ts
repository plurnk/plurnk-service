import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "./Db.ts";

type Usage = {
    readers: number;
    collection: Promise<void> | null;
    idleWaiters: Array<() => void>;
};

type ReadLease = {
    readonly db: Db;
    active: boolean;
};

// {§matcher-dispatch}, {§content-store}: collection cannot remove
// a not-yet-published artifact or its source. This grants no resource ownership.
// Uses remain parallel; opportunistic `collect` skips while busy, `collectWhenIdle`
// drains active readers before collecting, and new uses await an active collector.
export default class ContentUse {
    static readonly #databases = new WeakMap<Db, Usage>();
    static readonly #activeReads = new AsyncLocalStorage<ReadonlySet<ReadLease>>();

    static #usage(db: Db): Usage {
        let usage = ContentUse.#databases.get(db);
        if (usage === undefined) {
            usage = { readers: 0, collection: null, idleWaiters: [] };
            ContentUse.#databases.set(db, usage);
        }
        return usage;
    }

    static #holdsRead(db: Db): boolean {
        const leases = ContentUse.#activeReads.getStore();
        if (leases === undefined) return false;
        for (const lease of leases) {
            if (lease.db === db && lease.active) return true;
        }
        return false;
    }

    static async read<T>(db: Db, action: () => Promise<T>): Promise<T> {
        const usage = ContentUse.#usage(db);
        // Nested reads on the same db inside an active read lease must not stall behind a
        // draining collector that is itself waiting on the outer read lease to finish.
        if (!ContentUse.#holdsRead(db)) {
            while (usage.collection !== null) await usage.collection;
        }
        usage.readers++;
        const lease: ReadLease = { db, active: true };
        const parent = ContentUse.#activeReads.getStore();
        const next = new Set(parent);
        next.add(lease);
        try {
            return await ContentUse.#activeReads.run(next, action);
        } finally {
            lease.active = false;
            usage.readers--;
            if (usage.readers === 0 && usage.idleWaiters.length > 0) {
                const waiters = usage.idleWaiters.splice(0);
                for (const wake of waiters) wake();
            }
        }
    }

    static async collect<T>(db: Db, action: () => Promise<T>): Promise<T | null> {
        const usage = ContentUse.#usage(db);
        if (usage.readers > 0 || usage.collection !== null) return null;
        const barrier = Promise.withResolvers<void>();
        usage.collection = barrier.promise;
        try { return await action(); }
        finally {
            usage.collection = null;
            barrier.resolve();
        }
    }

    // {§storage-quota} {§content-store} Explicit and emergency reclamation drains active readers
    // while queueing new readers behind the barrier, refusing to deadlock if called re-entrantly.
    static async collectWhenIdle<T>(db: Db, action: () => Promise<T>): Promise<T | null> {
        if (ContentUse.#holdsRead(db)) return null;
        const usage = ContentUse.#usage(db);
        while (usage.collection !== null) await usage.collection;
        const barrier = Promise.withResolvers<void>();
        usage.collection = barrier.promise;
        try {
            while (usage.readers > 0) {
                await new Promise<void>((resolve) => { usage.idleWaiters.push(resolve); });
            }
            return await action();
        } finally {
            usage.collection = null;
            barrier.resolve();
        }
    }
}
