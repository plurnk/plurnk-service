// Envelope lifecycle helpers for module clients. SPEC {§connection-lifecycle}.
//
// A client-interface module receives this value from an explicit workspace create
// or attach call. Binding a workspace mints nothing and retains no transport binding;
// each client operation allocates and settles its own administrative loop in the runtime session.

import AdministrativeLoop from "../session/AdministrativeLoop.ts";
import type { Db } from "../sql/Db.ts";
import crypto from "node:crypto";
import GitMembership from "../schemes/git-membership.ts";
import Results, { OperationFailureError, type SchemeResult } from "../sql/results.ts";
import LoopLifecycle from "../session/LoopLifecycle.ts";
import SessionName from "../session/SessionName.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import {
    isSessionVisibility,
    lifecycleOfLoopStatus,
    parseStoredSessionCapabilityScope,
    selectSessionLoop,
    type ApplicationSessionKind,
    type ClientEnvelope,
    type LoopLifecycle as SessionLifecycle,
    type SessionCapabilityScope,
    type SessionVisibility,
} from "@plurnk/plurnk-contracts";

const envelopeFailure = (
    owner: string,
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
): OperationFailureError => new OperationFailureError(
    Results.failure(owner, code, status, detail, {}, extensions),
);

export interface WorkspaceRow {
    id: number;
    name: string;
    project_root: string | null;
    created_at: string;
    // {§machine-processes}
    archived_at: string | null;
}

// The stored envelope; the daemon adds the folder's label, which needs its home ({§execution-output-identity}).
export type WorkspaceEnvelope = Omit<ClientEnvelope, "projectLabel">;

export interface SessionRow {
    id: number;
    name: string;
    createdAt: string;
    origin: "model" | "_plurnk";
    owner: string;
    parentSessionId: number | null;
    // {§machine-processes}
    archivedAt: string | null;
    title?: string | null;
    persona?: string | null;
    visibility?: SessionVisibility;
    capabilityScope?: readonly string[] | null;
    workloadSubject?: string;
    // {§application-session-observation}
    kind: ApplicationSessionKind;
    lifecycle: SessionLifecycle;
}

interface RawSessionQueryRow {
    id: number;
    name: string;
    created_at: string;
    origin: "model" | "_plurnk";
    owner: string;
    parentSessionId: number | null;
    archived_at: string | null;
    title?: string | null;
    persona?: string | null;
    provider_identity?: string;
    capability_scope?: string | null;
    visibility?: string;
    kind: ApplicationSessionKind;
    loopObservations: string;
}

export const sessionLifecycle = (loopObservations: string): SessionLifecycle => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- {§db-migrations}: the session query's loop observations, as its SQL aggregates them
    const loops = JSON.parse(loopObservations) as Array<{ status: number; sequence: number; terminatedAt: string | null }>;
    return lifecycleOfLoopStatus(selectSessionLoop(loops)?.status);
};

export const projectSessionRow = <T extends RawSessionQueryRow>(
    row: T,
): Omit<T, "created_at" | "archived_at" | "loopObservations" | "title" | "persona" | "provider_identity" | "capability_scope" | "visibility"> & {
    createdAt: string;
    archivedAt: string | null;
    lifecycle: SessionLifecycle;
    title?: string;
    persona?: string;
    visibility: SessionVisibility;
    capabilityScope: readonly string[] | null;
    workloadSubject?: string;
} => {
    const {
        created_at: createdAt,
        archived_at: archivedAt,
        loopObservations,
        title,
        persona,
        provider_identity: providerIdentity,
        capability_scope: rawCapabilityScope,
        visibility: rawVisibility,
        ...rest
    } = row;
    return {
        ...rest,
        createdAt,
        archivedAt,
        ...(typeof title === "string" ? { title } : {}),
        ...(typeof persona === "string" ? { persona } : {}),
        visibility: isSessionVisibility(rawVisibility) ? rawVisibility : "workspace",
        capabilityScope: parseStoredSessionCapabilityScope(rawCapabilityScope),
        ...(typeof providerIdentity === "string" && providerIdentity.length > 0
            ? { workloadSubject: `agent/${providerIdentity}` }
            : {}),
        lifecycle: sessionLifecycle(loopObservations),
    };
};

export interface SessionQuery {
    origin?: SessionRow["origin"];
    parentSessionId?: number | null;
    archived?: boolean;
}

export default class Envelope {
    // {§execution-output-identity} — five characters from the line-anchor alphabet, no prefix:
    // a name says nothing about where the workspace came from.
    static readonly AUTO_NAME_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

    static generateWorkspaceName(): string {
        let name: string;
        do {
            name = Array.from({ length: 5 }, () => Envelope.AUTO_NAME_ALPHABET[crypto.randomInt(Envelope.AUTO_NAME_ALPHABET.length)]).join("");
        } while (!/[A-Za-z]/u.test(name));
        return name;
    }

    static async createClientEnvelope(
        db: Db,
        opts: { name?: string; projectRoot?: string | null; client?: string; config?: ReadonlyMap<string, string> } = {},
    ): Promise<WorkspaceEnvelope> {
        const projectRoot = opts.projectRoot ?? null;
        const settings = JSON.stringify(opts.client === undefined ? {} : { client: opts.client });
        const insert = (name: string) => db.envelope_insert_workspace.get<{ id: number; name: string; project_root: string | null }>({ name, project_root: projectRoot, settings });
        let workspace = opts.name === undefined ? undefined : await insert(opts.name);
        // An auto-name is unique by construction: a colliding draw is redrawn, never surfaced.
        while (workspace === undefined && opts.name === undefined) workspace = await insert(Envelope.generateWorkspaceName());
        if (workspace === undefined) {
            const name = opts.name!;
            // {§machine-processes} An archived workspace still holds its name.
            const holder = await db.envelope_get_workspace_by_name.get<{ archived_at: string | null }>({ name });
            throw envelopeFailure(
                "daemon:workspace",
                "name-conflict",
                409,
                `Workspace name '${name}' is already in use${holder === undefined || holder.archived_at === null ? "" : " by an archived workspace"}.`,
                {
                    name,
                    recovery: "Choose another workspace name or attach to the existing workspace.",
                    retryable: false,
                },
            );
        }
        if (opts.config !== undefined) {
            for (const [key, value] of opts.config) {
                await WorkspaceConfig.put(db, workspace.id, key, value);
            }
        }
        // SPEC {§membership} D4 — establish git-ls-files membership at workspace setup so
        // tracked files are members before the first op. No-op when projectRoot is
        // null (headless) or not a git working tree.
        await GitMembership.resolveGitMembership(db, workspace.id, undefined);
        return { workspaceId: workspace.id, workspaceName: workspace.name, projectRoot: workspace.project_root };
    }

    static async attachToWorkspace(db: Db, workspaceId: number): Promise<WorkspaceEnvelope> {
        const workspace = await db.envelope_get_workspace.get<{ id: number; name: string; project_root: string | null }>({ id: workspaceId });
        if (workspace === undefined) {
            throw envelopeFailure(
                "daemon:workspace",
                "workspace-not-found",
                404,
                `Workspace ${workspaceId} does not exist.`,
                { workspaceId },
            );
        }
        return { workspaceId: workspace.id, workspaceName: workspace.name, projectRoot: workspace.project_root };
    }

    // Client operation loop allocator. One operation allocates one administrative loop, opened by its
    // actor ({§connection-lifecycle}); its statements become ordered turns and settlement closes it.
    static async ensureClientLoop(db: Db, sessionId: number, actor: string): Promise<number> {
        return (await AdministrativeLoop.open(db, sessionId, actor)).id;
    }

    // Model-session allocator ({§machine-processes}). A person's client operations journal in the runtime
    // session, never here, so the packet, rendered from the model session, never carries them
    // ({§connection-lifecycle}). The module resolves and retains the binding.
    // {§methods-workspace-create}: a fresh session is a named, empty-log, model-origin session,
    // distinct from a history-copying fork.
    static async createModelSession(
        db: Db,
        workspaceId: number,
        name?: string,
        parentSessionId?: number,
        owner?: string,
        persona?: string | null,
        capabilityScope?: SessionCapabilityScope,
        visibility?: SessionVisibility,
    ): Promise<{ id: number; name: string }> {
        const options = {
            workspaceId,
            parentSessionId,
            owner,
            ...(persona === undefined ? {} : { persona }),
            ...(capabilityScope === undefined ? {} : { capabilityScope }),
            ...(visibility === undefined ? {} : { visibility }),
            origin: "model" as const,
        };
        return name === undefined
            ? SessionName.claimAuto(db, options)
            : SessionName.claimNamed(db, name, options);
    }

    static async listSessionsForWorkspace(
        db: Db,
        workspaceId: number,
        query: SessionQuery = {},
    ): Promise<SessionRow[]> {
        const filterParent = Object.hasOwn(query, "parentSessionId");
        const rows = await db.envelope_list_sessions_for_workspace.all<RawSessionQueryRow>({
            workspace_id: workspaceId,
            origin: query.origin ?? null,
            filter_parent: filterParent ? 1 : 0,
            parent_session_id: query.parentSessionId ?? null,
            archived: query.archived === undefined ? null : query.archived ? 1 : 0,
        });
        return rows.map(projectSessionRow);
    }

    // {§methods-workspace-create}: expose root-session loop seeds directly,
    // without forcing clients to reconstruct prompt history from log rows.
    static async listPromptsForWorkspace(db: Db, workspaceId: number, limit: number, sessionId: number | null): Promise<string[]> {
        const rows = await db.envelope_list_workspace_prompts.all<{ prompt: string }>({ workspace_id: workspaceId, limit, session_id: sessionId });
        return rows.map((r) => r.prompt);
    }

    static async closeClientLoop(db: Db, loopId: number, result: SchemeResult): Promise<void> {
        const exact = structuredClone(Results.assert(result));
        if (exact.problem !== undefined && exact.problem.instance === undefined) {
            Results.attachInstance(exact, await LoopLifecycle.address(db, loopId));
        }
        await db.envelope_close_client_loop.run({
            status: LoopLifecycle.projectStatus(exact.status),
            result: JSON.stringify(exact),
            loop_id: loopId,
        });
    }

    static async listWorkspaces(db: Db, archived?: boolean): Promise<WorkspaceRow[]> {
        return await db.envelope_list_workspaces.all<WorkspaceRow>({ archived: archived === undefined ? null : archived ? 1 : 0 });
    }

    // workspace.rename — the workspace name is a mutable handle (vs a session's immutable
    // name, {§machine-processes}). Mutates workspaces.name only; the UNIQUE constraint is
    // the real guard against collision (the handler pre-checks for a clean error).
    static async updateWorkspaceName(db: Db, workspaceId: number, name: string): Promise<string> {
        const row = await db.envelope_set_workspace_name.get<{ id: number; name: string }>({ id: workspaceId, name });
        if (row === undefined) {
            const workspace = await db.envelope_get_workspace.get<{ id: number }>({ id: workspaceId });
            if (workspace !== undefined) {
                throw envelopeFailure(
                    "daemon:workspace",
                    "name-conflict",
                    409,
                    `Workspace name '${name}' is already in use.`,
                    {
                        workspaceId,
                        name,
                        recovery: "Choose another workspace name.",
                        retryable: false,
                    },
                );
            }
            throw envelopeFailure(
                "daemon:workspace",
                "workspace-not-found",
                404,
                `Workspace ${workspaceId} does not exist.`,
                { workspaceId },
            );
        }
        return row.name;
    }
}
