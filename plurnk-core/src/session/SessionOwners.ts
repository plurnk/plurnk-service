import { Validator, type SessionOwner } from "@plurnk/plurnk-contracts";
import type { Db } from "../sql/Db.ts";
import type ExecutorRegistry from "../schemes/ExecutorRegistry.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import ToolResources from "../teaching/ToolResources.ts";

type OwnerRow = { address: string; tools: string; interactive: number };

// {§session-ownership} Presence is deliberately absent: disconnect does not erase capabilities.
export default class SessionOwners {
    static async register(db: Db, workspaceId: number, owner: SessionOwner): Promise<void> {
        const exact = Validator.assertSessionOwner(owner);
        if (exact.address === "_plurnk") throw new OperationFailureError(Results.failure(
            "session:owner", "runtime-owner-reserved", 409, "The runtime owner cannot be registered by a client.",
        ));
        await db.session_owner_register.run({
            workspace_id: workspaceId, address: exact.address, tools: JSON.stringify(exact.tools), interactive: exact.interactive ? 1 : 0,
        });
    }

    // {§connection-lifecycle} A person becomes an owner by starting a session, with no tools until a
    // client registers them.
    static async admit(db: Db, workspaceId: number, address: string): Promise<void> {
        const exact = Validator.assertSessionOwner({ address, tools: [], interactive: false });
        await db.session_owner_admit.run({ workspace_id: workspaceId, address: exact.address });
    }

    static #project(row: OwnerRow | undefined, identity: string): SessionOwner {
        if (row === undefined) throw new Error(`${identity} has no owner.`);
        return Validator.assertSessionOwner({ address: row.address, tools: JSON.parse(row.tools) as unknown, interactive: row.interactive === 1 });
    }

    static async read(db: Db, sessionId: number): Promise<SessionOwner> {
        return SessionOwners.#project(await db.session_owner_read.get<OwnerRow>({ session_id: sessionId }), `Session ${sessionId}`);
    }

    static async forLoop(db: Db, loopId: number): Promise<SessionOwner> {
        return SessionOwners.#project(await db.session_owner_for_loop.get<OwnerRow>({ loop_id: loopId }), `Loop ${loopId}`);
    }

    // {§session-ownership} A person attends the loop's owner: a park only a person can end may wait for it.
    static async interactive(db: Db, loopId: number): Promise<boolean> {
        return (await SessionOwners.forLoop(db, loopId)).interactive;
    }

    // {§session-ownership} Only a person answers: the owner must be attended and declare the tool.
    static receives(owner: SessionOwner, toolName: string): boolean {
        return owner.interactive && owner.tools.includes(toolName);
    }

    // {§question-tool} Hide interaction tool documents when this session's owner does not receive them.
    static async referenceVisibility(
        db: Db,
        workspaceId: number,
        sessionId: number,
        executors: ExecutorRegistry | undefined,
    ): Promise<(pathname: string) => boolean> {
        const candidates: Array<{ readonly runtime: string; readonly tool?: string; readonly name: string }> = [];
        for (const runtime of executors?.availableRuntimes(workspaceId) ?? []) {
            const entry = executors?.entry(runtime, workspaceId);
            if (entry?.executor?.manifest.traits?.includes("interaction") === true) {
                candidates.push({ runtime, name: runtime });
                continue;
            }
            for (const registered of executors?.toolRegistry(runtime, workspaceId)?.tools ?? []) {
                if (registered.traits?.includes("interaction") === true) {
                    candidates.push({ runtime, tool: registered.target, name: registered.target });
                }
            }
        }
        if (candidates.length === 0) return () => true;
        const owner = await SessionOwners.read(db, sessionId);
        const unreceived = candidates
            .filter(({ name }) => !SessionOwners.receives(owner, name))
            .map(({ runtime, tool }) => ({ runtime, ...(tool === undefined ? {} : { tool }) }));
        if (unreceived.length === 0) return () => true;
        const hidden = unreceived.map(({ runtime, tool }) => {
            const resourcesPath = executors?.entry(runtime, workspaceId)?.resourcesPath;
            if (tool === undefined) return ToolResources.documents(runtime, resourcesPath);
            const tools = executors?.toolRegistry(runtime, workspaceId)?.tools ?? [];
            const allToolsUnreceived = tools.length > 0 && tools.every((candidate) =>
                unreceived.some((denied) => denied.runtime === runtime && denied.tool === candidate.target));
            if (allToolsUnreceived) return ToolResources.documents(runtime, resourcesPath);
            const toolDoc = ToolResources.toolDocumentPath(runtime, tool, resourcesPath);
            const toolMd = `${toolDoc.slice(0, -".json".length)}.md`;
            return (pathname: string) => pathname === toolDoc || pathname === toolMd;
        });
        return (pathname) => !hidden.some((documents) => documents(pathname));
    }

    static async registered(db: Db, workspaceId: number, address: string): Promise<SessionOwner> {
        const row = await db.session_owner_registered.get<OwnerRow>({ workspace_id: workspaceId, address });
        if (row === undefined) throw new OperationFailureError(Results.failure(
            "session:owner", "owner-not-found", 404, `Owner '${address}' is not registered in workspace ${workspaceId}.`,
            {}, { workspaceId, owner: address },
        ));
        return SessionOwners.#project(row, `Owner '${address}'`);
    }

    static async claim(
        db: Db,
        workspaceId: number,
        sessionId: number,
        owner: string,
        posture?: { readonly interactive: boolean; readonly tools: readonly string[] },
    ): Promise<SessionOwner> {
        await SessionOwners.registered(db, workspaceId, owner);
        const exactPosture = posture === undefined
            ? null
            : Validator.assertSessionOwner({ address: owner, interactive: posture.interactive, tools: [...posture.tools] });
        await db.session_owner_claim.run({
            workspace_id: workspaceId,
            session_id: sessionId,
            owner,
            has_posture: exactPosture === null ? 0 : 1,
            owner_interactive: exactPosture === null ? null : (exactPosture.interactive ? 1 : 0),
            owner_tools: exactPosture === null ? null : JSON.stringify(exactPosture.tools),
        });
        await db.session_owner_claim_interactions.run({ workspace_id: workspaceId, session_id: sessionId, owner });
        return SessionOwners.read(db, sessionId);
    }
}

interface ActiveControllerLease {
    readonly owner: string;
    readonly interactive: boolean;
    readonly tools: readonly string[];
}

// {§session-ownership} Single-authority live controller lease table in Core (#1896).
// Aggregates concurrent controlling peers per session (interactive = any, tools = union),
// recomputes deterministically when a peer releases or disconnects while another controller
// remains, and leaves durable SQLite posture intact when the last controller disconnects.
export class SessionControlLeases {
    readonly #bySession = new Map<string, Map<string, ActiveControllerLease>>();

    static #key(workspaceId: number, sessionId: number): string {
        return `${workspaceId}:${sessionId}`;
    }

    static #aggregate(leases: Iterable<ActiveControllerLease>): { readonly owner: string; readonly interactive: boolean; readonly tools: readonly string[] } {
        let owner = "";
        let interactive = false;
        const tools = new Set<string>();
        for (const lease of leases) {
            owner = lease.owner;
            if (lease.interactive) interactive = true;
            for (const tool of lease.tools) tools.add(tool);
        }
        return { owner, interactive, tools: [...tools] };
    }

    async acquire(
        db: Db,
        args: {
            readonly workspaceId: number;
            readonly sessionId: number;
            readonly controllerId: string;
            readonly owner: string;
            readonly interactive: boolean;
            readonly tools: readonly string[];
        },
    ): Promise<SessionOwner> {
        const exact = Validator.assertSessionOwner({
            address: args.owner,
            interactive: args.interactive,
            tools: [...args.tools],
        });
        if (exact.address === "_plurnk") {
            throw new OperationFailureError(Results.failure(
                "session:owner", "runtime-owner-reserved", 409, "The runtime owner cannot be claimed by a client.",
            ));
        }
        await SessionOwners.admit(db, args.workspaceId, exact.address);
        const key = SessionControlLeases.#key(args.workspaceId, args.sessionId);
        let leases = this.#bySession.get(key);
        if (leases === undefined) {
            leases = new Map();
            this.#bySession.set(key, leases);
        }
        leases.set(args.controllerId, {
            owner: exact.address,
            interactive: exact.interactive,
            tools: exact.tools,
        });
        const effective = SessionControlLeases.#aggregate(leases.values());
        return SessionOwners.claim(db, args.workspaceId, args.sessionId, exact.address, {
            interactive: effective.interactive,
            tools: effective.tools,
        });
    }

    async release(
        db: Db,
        args: {
            readonly controllerId: string;
            readonly workspaceId?: number;
            readonly sessionId?: number;
        },
    ): Promise<void> {
        const matches: Array<{ readonly key: string; readonly workspaceId: number; readonly sessionId: number }> = [];
        for (const [key, leases] of this.#bySession.entries()) {
            if (!leases.has(args.controllerId)) continue;
            const sep = key.indexOf(":");
            const workspaceId = Number(key.slice(0, sep));
            const sessionId = Number(key.slice(sep + 1));
            if (args.workspaceId !== undefined && workspaceId !== args.workspaceId) continue;
            if (args.sessionId !== undefined && sessionId !== args.sessionId) continue;
            matches.push({ key, workspaceId, sessionId });
        }
        for (const { key, workspaceId, sessionId } of matches) {
            const leases = this.#bySession.get(key);
            if (leases === undefined) continue;
            leases.delete(args.controllerId);
            if (leases.size === 0) {
                this.#bySession.delete(key);
                continue;
            }
            const effective = SessionControlLeases.#aggregate(leases.values());
            try {
                await SessionOwners.claim(db, workspaceId, sessionId, effective.owner, {
                    interactive: effective.interactive,
                    tools: effective.tools,
                });
            } catch {
                // Session or workspace may already have been deleted concurrently.
            }
        }
    }

    clearSession(workspaceId: number, sessionId: number): void {
        this.#bySession.delete(SessionControlLeases.#key(workspaceId, sessionId));
    }

    clearWorkspace(workspaceId: number): void {
        const prefix = `${workspaceId}:`;
        for (const key of [...this.#bySession.keys()]) {
            if (key.startsWith(prefix)) this.#bySession.delete(key);
        }
    }

    clear(): void {
        this.#bySession.clear();
    }
}
