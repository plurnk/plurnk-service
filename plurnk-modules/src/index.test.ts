// {§module-contract} {§module-seam-slices} — the contract is abstractions only, and its slices compose
// as specified. The `Assignable` witnesses are checked by `tsc --noEmit` (test:lint).
import test from "node:test";
import { strict as assert } from "node:assert";
import * as contract from "./index.ts";
import type {
    DaemonModule,
    FunctionalityAdapter,
    FunctionalityPosture,
    FunctionalitySeam,
    FunctionalityServiceDefinition,
    FunctionalityWorkspaceGate,
    HttpModuleSurface,
    ModuleActionContext,
    ModuleQuiescence,
    ModuleSetupSeam,
    WorkspaceModuleEntryListQuery,
    WorkspaceModuleEntryRecord,
} from "./index.ts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";

type Assignable<From, To> = [From] extends [To] ? true : false;

// Stand-ins for what other families own: a prepared runtime and a scheme facet.
interface Runtime { readonly runtime: string }
interface Facet { claims(pathname: string): boolean }
type HostSeam = ModuleSetupSeam & FunctionalitySeam<Runtime, Facet>;
type NarrowSetup = Pick<ModuleSetupSeam, "readWorkspaceEnvironment"> & FunctionalitySeam;
type EntrySetup = Pick<
    ModuleSetupSeam,
    | "readWorkspaceConfigKey"
    | "readWorkspaceModuleEntry"
    | "listWorkspaceModuleEntries"
    | "writeWorkspaceModuleEntry"
    | "deleteWorkspaceModuleEntry"
    | "clearWorkspaceModuleEntries"
>;
type NarrowStart = Pick<ApplicationPort, "listWorkspaces">;

test("{§module-contract} the module contract holds only abstractions: nothing of it exists at runtime", () => {
    assert.deepEqual(Object.keys(contract), []);
});

test("{§module-contract} a module typed by the slices it uses is accepted by a host that offers more", () => {
    const accepted: Assignable<DaemonModule<NarrowSetup, NarrowStart>, DaemonModule<HostSeam>> = true;
    const entryAccepted: Assignable<DaemonModule<EntrySetup, NarrowStart>, DaemonModule<HostSeam>> = true;
    assert.equal(accepted, true);
    assert.equal(entryAccepted, true);
});

test("{§module-seam-slices} keyed workspace module entry and action-context types compose cleanly with ModuleSetupSeam", async () => {
    const stored: WorkspaceModuleEntryRecord = {
        key: "auth0|123",
        value: { id: "auth0|123", userName: "alice" },
        updatedAt: "2026-12-21T00:00:00.000Z",
    };
    const query: WorkspaceModuleEntryListQuery = { prefix: "auth0|", afterKey: "auth0|100", limit: 50 };
    const ctx: ModuleActionContext = {
        scope: "workspace",
        workspaceId: 1,
        subject: "auth0|123",
        actor: { id: "auth0|123", handle: "alice", name: "Alice" },
        scopes: ["acp:gookie"],
        isAdmin: true,
    };
    const seam: EntrySetup = {
        readWorkspaceModuleEntry: async (_ws, _owner, _kind, key) => (key === stored.key ? stored : null),
        listWorkspaceModuleEntries: async (_ws, _owner, _kind, q) =>
            q?.prefix !== undefined && stored.key.startsWith(q.prefix) ? [stored] : [],
        writeWorkspaceModuleEntry: async (_ws, _owner, _kind, key, value) => ({
            key,
            value,
            updatedAt: stored.updatedAt,
        }),
        deleteWorkspaceModuleEntry: async (_ws, _owner, _kind, key) => key === stored.key,
        clearWorkspaceModuleEntries: async () => 1,
    };
    assert.deepEqual(await seam.readWorkspaceModuleEntry?.(1, "plurnk:actors", "actor", "auth0|123"), stored);
    assert.deepEqual(await seam.listWorkspaceModuleEntries?.(1, "plurnk:actors", "actor", query), [stored]);
    assert.equal((await seam.writeWorkspaceModuleEntry?.(1, "plurnk:actors", "actor", "u2", { ok: true }))?.key, "u2");
    assert.equal(await seam.deleteWorkspaceModuleEntry?.(1, "plurnk:actors", "actor", "auth0|123"), true);
    assert.equal(await seam.clearWorkspaceModuleEntries?.(1, "plurnk:actors", "actor"), 1);
    assert.equal(ctx.isAdmin, true);
});

test("{§module-contract} {§functionality-adapter} an adapter that prepares no runtime and exposes no facet fits every family's adapter type", () => {
    const fits: Assignable<FunctionalityAdapter, FunctionalityAdapter<Runtime, Facet>> = true;
    const gateFits: Assignable<FunctionalityWorkspaceGate, NonNullable<FunctionalityAdapter["workspaceGate"]>> = true;
    const selectionFits: Assignable<readonly ("session")[], NonNullable<FunctionalityAdapter["selectionScopes"]>> = true;
    const postureFits: Assignable<FunctionalityPosture, NonNullable<FunctionalityServiceDefinition["posture"]>> = true;
    assert.equal(fits, true);
    assert.equal(gateFits, true);
    assert.equal(selectionFits, true);
    assert.equal(postureFits, true);
});

test("{§module-contract} what a family owns is not in the base slice", () => {
    const schemes: Assignable<ModuleSetupSeam, { registerScheme(name: string, handler: object): Promise<void> }> = false;
    const execs: Assignable<ModuleSetupSeam, { registerRuntimes(runtimes: readonly unknown[]): void }> = false;
    const surface: HttpModuleSurface = { id: "status", path: "/status/", label: "Status board", glyph: "◉" };
    const quiescence = (): ModuleQuiescence => ({ blockers: ["status:connected"], nextWakeAt: null });
    const mod: DaemonModule<NarrowSetup, NarrowStart> = { mounts: ["/status"], surfaces: [surface], quiescence };
    assert.deepEqual([schemes, execs, mod.surfaces?.[0]?.id, mod.quiescence?.()], [false, false, "status", { blockers: ["status:connected"], nextWakeAt: null }]);
});
