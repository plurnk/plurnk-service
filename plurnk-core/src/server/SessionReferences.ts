import { serializeSessionCapabilityScope } from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { Db } from "../sql/Db.ts";
import SessionName from "../session/SessionName.ts";
import Envelope from "./envelope.ts";

type EnsureArgs = Parameters<ApplicationPort["ensureSessionReference"]>[0];
type Binding = NonNullable<Awaited<ReturnType<ApplicationPort["readSessionReference"]>>>;

/** {§session-external-reference} All three records are committed by the allocation view. */
export default class SessionReferences {
    static async read(db: Db, { namespace, reference }: Parameters<ApplicationPort["readSessionReference"]>[0]): Promise<Binding | null> {
        return await db.session_reference_read.get<Binding>({ namespace, reference }) ?? null;
    }

    static async ensure(db: Db, { namespace, reference, capabilityScope }: EnsureArgs): Promise<{ binding: Binding; created: boolean }> {
        const serializedScope = capabilityScope === undefined ? null : serializeSessionCapabilityScope(capabilityScope);
        while (true) {
            const allocated = await db.session_reference_allocate_scoped.get({
                namespace, reference,
                workspace_name: Envelope.generateWorkspaceName(),
                session_name: SessionName.short(),
                capability_scope: serializedScope,
            });
            const binding = await SessionReferences.read(db, { namespace, reference });
            if (binding !== null) return { binding, created: allocated !== undefined };
            if (allocated !== undefined) throw new Error("Allocated session reference is absent after commit.");
            // A colliding automatic workspace name created nothing; redraw under {§execution-output-identity}.
        }
    }

    static async bind(
        db: Db,
        {
            workspaceId,
            sessionId,
            namespace,
            reference,
        }: {
            readonly workspaceId: number;
            readonly sessionId: number;
            readonly namespace: string;
            readonly reference: string;
        },
    ): Promise<{ readonly status: "bound" | "conflict"; readonly binding: Binding }> {
        await db.session_reference_bind.get({ namespace, reference, session_id: sessionId });
        const existing = await SessionReferences.read(db, { namespace, reference });
        if (existing === null) {
            throw new Error(`Session reference '${namespace}:${reference}' missing after bind.`);
        }
        if (existing.workspaceId === workspaceId && existing.sessionId === sessionId) {
            return { status: "bound", binding: existing };
        }
        return { status: "conflict", binding: existing };
    }

    static async unbind(db: Db, { namespace, reference }: Parameters<ApplicationPort["readSessionReference"]>[0]): Promise<boolean> {
        const deleted = await db.session_reference_unbind.get<{ reference: string }>({ namespace, reference });
        return deleted !== undefined;
    }
}
