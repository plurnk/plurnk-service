// Session documentation projections of the shared workspace environment.
// Reconcile on reader demand and after workspace Functionality changes directly into `plurnk:///`
// and `mcp:///` entries ({§session-initialization-entry}, {§tools-resource-materialization}) without
// recording synthetic `_plurnk` turns or pinning superseded catalog revisions (#1695).
import { createHash } from "node:crypto";
import type Engine from "../core/Engine.ts";
import type { Db } from "../core/Db.ts";

export default class LoopDocs {
    // {§tools-resource-materialization} —
    // the generated-reference surface tracks a content signature so repeated
    // boot/module-publish materializations dispatch nothing when nothing changed.
    static #signatures = new WeakMap<object, Map<number, string>>();
    static #materializations = new WeakMap<object, Map<number, Promise<void>>>();

    static evict(db: Db, workspaceId: number): void {
        LoopDocs.#signatures.get(db)?.delete(workspaceId);
    }

    static async materialize(engine: Engine, db: Db, workspaceId: number): Promise<void> {
        const pending = LoopDocs.#materializations.get(db) ?? new Map<number, Promise<void>>();
        const existing = pending.get(workspaceId);
        if (existing !== undefined) return existing;
        const work = LoopDocs.#materialize(engine, db, workspaceId);
        pending.set(workspaceId, work);
        LoopDocs.#materializations.set(db, pending);
        try {
            await work;
        } finally {
            pending.delete(workspaceId);
        }
    }

    static async #materialize(engine: Engine, db: Db, workspaceId: number): Promise<void> {
        const desired = new Map<string, { scheme: "plurnk" | "mcp"; pathname: string; content: string }>(
            (await engine.referenceEntries(workspaceId)).map((entry) => [`${entry.scheme}:${entry.pathname}`, entry]),
        );

        const signature = createHash("sha256")
            .update([...desired.entries()].map(([key, { content }]) => `${key}\u0000${content}`).join("\u0001"))
            .digest("hex");
        const byWorkspace = LoopDocs.#signatures.get(db) ?? new Map<number, string>();
        if (byWorkspace.get(workspaceId) === signature) return;

        const materialized = await db.loop_docs_materialized.all<{
            scheme: "plurnk" | "mcp";
            pathname: string;
            content: string | null;
        }>({
            workspace_id: workspaceId,
        });
        const current = new Map(materialized.map(({ scheme, pathname, content }) => [`${scheme}:${pathname}`, { scheme, pathname, content }]));
        const deletes: Array<{ scheme: "plurnk" | "mcp"; pathname: string }> = [];
        for (const [key, { scheme, pathname }] of current) {
            if (desired.has(key)) continue;
            deletes.push({ scheme, pathname });
        }
        const writes: Array<{ scheme: "plurnk" | "mcp"; pathname: string; content: string }> = [];
        for (const [key, { scheme, pathname, content }] of desired) {
            if (current.get(key)?.content === content) continue;
            writes.push({ scheme, pathname, content });
        }

        if (writes.length > 0 || deletes.length > 0) {
            await engine.reconcileReferenceEntries(workspaceId, writes, deletes);
        }
        byWorkspace.set(workspaceId, signature);
        LoopDocs.#signatures.set(db, byWorkspace);
    }
}
