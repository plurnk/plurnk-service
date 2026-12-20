import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "../sql/Db.ts";
import type HostPaths from "../config/HostPaths.ts";

// {§module-seam-slices}
export default class WorkspaceStorage {
    readonly #db: Db;
    readonly #paths: HostPaths;

    constructor(db: Db, paths: HostPaths) {
        this.#db = db;
        this.#paths = paths;
    }

    async serviceDirectory(namespaceOwner: string): Promise<string> {
        if (["", ".", ".."].includes(namespaceOwner)) throw new Error("A module storage directory requires a namespace owner.");
        const directory = join(this.#paths.stateDir, "service", encodeURIComponent(namespaceOwner));
        await mkdir(directory, { recursive: true, mode: 0o700 });
        return directory;
    }

    async directory(workspaceId: number, namespaceOwner: string): Promise<string> {
        if (["", ".", ".."].includes(namespaceOwner)) throw new Error("A module storage directory requires a namespace owner.");
        const row = await this.#db.workspace_storage_key.get<{ state: string }>({ workspace_id: workspaceId });
        if (row === undefined) throw new Error(`Workspace ${workspaceId} does not exist.`);
        const directory = join(this.#workspaceRoot(workspaceId, row.state), encodeURIComponent(namespaceOwner));
        await mkdir(directory, { recursive: true, mode: 0o700 });
        return directory;
    }

    // {§storage-quota} Read a workspace's existing state directory without allocating a new storage key.
    async existingWorkspaceDirectory(workspaceId: number): Promise<string | null> {
        const row = await this.#db.workspace_storage_key_read.get<{ state: string }>({ workspace_id: workspaceId });
        if (row === undefined) return null;
        return this.#workspaceRoot(workspaceId, row.state);
    }

    // {§storage-quota} Remove a previously resolved workspace state directory after workspace deletion.
    async removeDirectory(directory: string | null): Promise<void> {
        if (directory === null) return;
        await rm(directory, { recursive: true, force: true });
    }

    #workspaceRoot(workspaceId: number, encoded: string): string {
        const state: unknown = JSON.parse(encoded);
        const key = state !== null && typeof state === "object" && "key" in state ? state.key : undefined;
        if (typeof key !== "string" || !/^[a-f0-9]{32}$/u.test(key)) throw new Error(`Workspace ${workspaceId} has an invalid storage key.`);
        return join(this.#paths.stateDir, "workspaces", key);
    }
}
