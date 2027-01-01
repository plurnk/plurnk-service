// {§methods-workspace-create} {§machine-processes} {§session-scheme} {§session-external-reference}
// Workspace and session envelope operations, listing, overview, hiding, references, and forking.

import {
    SESSION_VISIBILITIES,
    intersectSessionCapabilityScopes,
    isSafeInteger,
    isSessionCapabilitySubset,
    isSessionVisibility,
    normalizeSessionCapabilityScope,
    serializeSessionCapabilityScope,
    type ApplicationGauge,
    type ApplicationLoopProjection,
    type ApplicationPersonaProjection,
    type ApplicationSessionCreation,
    type ApplicationSessionArchiving,
    type ApplicationSessionDeletion,
    type ApplicationSessionIdentity,
    type ApplicationSessionOverview,
    type ApplicationSessionProjection,
    type ApplicationSessionQuery,
    type ApplicationSessionTitling,
    type ApplicationWorkspaceArchiving,
    type ApplicationWorkspaceDeletion,
    type ClientEnvelope,
    type DaemonNotificationEvent,
    type DaemonNotificationPayloadMap,
    type SessionCapabilityScope,
    type SessionOwner,
    type SessionVisibility,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import { ConfigurationError, Knob } from "@plurnk/plurnk-meta";
import type { ProviderAccounting } from "@plurnk/plurnk-providers";
import { realpath, rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { Db } from "../sql/Db.ts";
import Engine from "../loop/Engine.ts";
import Fork, { ForkCursorInvalidError } from "../session/fork.ts";
import type HostPaths from "../config/HostPaths.ts";
import ProjectRootPolicy from "../config/ProjectRootPolicy.ts";
import Results from "../sql/results.ts";
import RuntimeSession from "../session/RuntimeSession.ts";
import { SessionNameConflictError } from "../session/SessionName.ts";
import SessionOwners, { SessionControlLeases } from "../session/SessionOwners.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import { observed } from "../observe/spans.ts";
import ClientInput from "./client-input.ts";
import type { NotifyTarget } from "./Daemon.ts";
import { daemonFailure } from "./daemon-results.ts";
import Envelope, { projectSessionRow, type WorkspaceEnvelope } from "./envelope.ts";
import Places, { type PlaceGates } from "./Places.ts";
import type SessionModels from "./SessionModels.ts";
import SessionOverview from "./SessionOverview.ts";
import SessionReferences from "./SessionReferences.ts";
import type StorageAccounting from "../schemes/StorageAccounting.ts";
import type WorkspaceStorage from "./WorkspaceStorage.ts";

export default class WorkspacePlaces {
    readonly #db: Db;
    readonly #hostPaths: HostPaths;
    readonly #engine: () => Engine;
    readonly #sessionModels: () => SessionModels;
    readonly #storageAccounting: (() => StorageAccounting | null) | undefined;
    readonly #workspaceStorage: WorkspaceStorage | undefined;
    readonly #evictWorkspace: ((workspaceId: number) => Promise<boolean>) | undefined;
    readonly #resolvePersona: ((workspaceId: number, personaName: string) => Promise<ApplicationPersonaProjection | null>) | undefined;
    readonly #personaPolicyChanged:
        | ((
              sessionId: number,
              override?: {
                  readonly persona?: string | null;
                  readonly visibility?: SessionVisibility;
                  readonly capabilityScope?: readonly string[] | null;
              },
          ) => Promise<void>)
        | undefined;
    readonly #explicitVisibilitySessions = new Set<number>();
    readonly #parseWorkspaceConfig: (raw: unknown) => Promise<{
        readonly plain: ReadonlyMap<string, string>;
        readonly secrets: ReadonlyMap<string, string>;
    }>;
    readonly #writeWorkspaceSecrets: ((workspaceId: number, secrets: ReadonlyMap<string, string>) => Promise<void>) | undefined;
    readonly #broadcast: <E extends DaemonNotificationEvent>(
        target: NotifyTarget,
        method: E,
        params: DaemonNotificationPayloadMap[E],
    ) => void;

    constructor(args: {
        readonly db: Db;
        readonly hostPaths: HostPaths;
        readonly engine: () => Engine;
        readonly sessionModels: () => SessionModels;
        readonly storageAccounting?: () => StorageAccounting | null;
        readonly workspaceStorage?: WorkspaceStorage;
        readonly evictWorkspace?: (workspaceId: number) => Promise<boolean>;
        readonly parseWorkspaceConfig: (raw: unknown) => Promise<{
            readonly plain: ReadonlyMap<string, string>;
            readonly secrets: ReadonlyMap<string, string>;
        }>;
        readonly writeWorkspaceSecrets?: (workspaceId: number, secrets: ReadonlyMap<string, string>) => Promise<void>;
        readonly resolvePersona?: (workspaceId: number, personaName: string) => Promise<ApplicationPersonaProjection | null>;
        readonly personaPolicyChanged?: (
            sessionId: number,
            override?: {
                readonly persona?: string | null;
                readonly visibility?: SessionVisibility;
                readonly capabilityScope?: readonly string[] | null;
            },
        ) => Promise<void>;
        readonly broadcast: <E extends DaemonNotificationEvent>(
            target: NotifyTarget,
            method: E,
            params: DaemonNotificationPayloadMap[E],
        ) => void;
    }) {
        this.#db = args.db;
        this.#hostPaths = args.hostPaths;
        this.#engine = args.engine;
        this.#sessionModels = args.sessionModels;
        this.#storageAccounting = args.storageAccounting;
        this.#workspaceStorage = args.workspaceStorage;
        this.#evictWorkspace = args.evictWorkspace;
        this.#parseWorkspaceConfig = args.parseWorkspaceConfig;
        this.#writeWorkspaceSecrets = args.writeWorkspaceSecrets;
        this.#resolvePersona = args.resolvePersona;
        this.#personaPolicyChanged = args.personaPolicyChanged;
        this.#broadcast = args.broadcast;
    }

    // {§execution-output-identity} — the folder as the daemon spells it for display: the spelling a default name takes.
    #projectLabel(projectRoot: string | null): string | null {
        return projectRoot === null ? null : this.#hostPaths.abbreviateUserPath(projectRoot);
    }

    #labelled(envelope: WorkspaceEnvelope): ClientEnvelope {
        return { ...envelope, projectLabel: this.#projectLabel(envelope.projectRoot) };
    }

    async assertSessionOwned(workspaceId: number, sessionId: number): Promise<void> {
        const owner = await this.#db.envelope_get_session_by_id.get<{ workspace_id: number }>({ id: sessionId });
        if (owner === undefined) {
            throw daemonFailure(
                "daemon:session",
                "session-not-found",
                404,
                `Session ${sessionId} does not exist.`,
                { sessionId },
            );
        }
        if (owner.workspace_id !== workspaceId) {
            throw daemonFailure(
                "daemon:session",
                "workspace-mismatch",
                409,
                `Session ${sessionId} does not belong to workspace ${workspaceId}.`,
                { sessionId, workspaceId, actualWorkspaceId: owner.workspace_id },
            );
        }
    }

    readonly #controlLeases = new SessionControlLeases();

    clearControlLeases(): void {
        this.#controlLeases.clear();
    }

    clearWorkspaceControlLeases(workspaceId: number): void {
        this.#controlLeases.clearWorkspace(workspaceId);
    }

    clearSessionControlLeases(workspaceId: number, sessionId: number): void {
        this.#controlLeases.clearSession(workspaceId, sessionId);
    }

    async registerSessionOwner(workspaceId: number, owner: SessionOwner): Promise<void> {
        const id = ClientInput.assertId("registerSessionOwner", "workspaceId", workspaceId);
        await SessionOwners.register(this.#db, id, owner);
    }

    async readSessionOwner(args: { readonly workspaceId: number; readonly sessionId: number }): Promise<SessionOwner> {
        const workspaceId = ClientInput.assertId("readSessionOwner", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("readSessionOwner", "sessionId", args.sessionId);
        const session = await this.readSession({ workspaceId, identity: { id: sessionId } });
        if (session === null) throw daemonFailure("session:owner", "session-not-found", 404,
            `Session ${sessionId} does not belong to workspace ${workspaceId}.`, { workspaceId, sessionId });
        return SessionOwners.read(this.#db, sessionId);
    }

    async claimSessionOwner(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly owner: string;
        readonly posture?: { readonly interactive: boolean; readonly tools: readonly string[] };
    }): Promise<SessionOwner> {
        const workspaceId = ClientInput.assertId("claimSessionOwner", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("claimSessionOwner", "sessionId", args.sessionId);
        const session = await this.readSession({ workspaceId, identity: { id: sessionId } });
        if (session === null) throw daemonFailure("session:owner", "session-not-found", 404,
            `Session ${sessionId} does not belong to workspace ${workspaceId}.`, { workspaceId, sessionId });
        return SessionOwners.claim(this.#db, workspaceId, sessionId, args.owner, args.posture);
    }

    async acquireSessionControl(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly controllerId: string;
        readonly owner: string;
        readonly interactive: boolean;
        readonly tools: readonly string[];
    }): Promise<SessionOwner> {
        const workspaceId = ClientInput.assertId("acquireSessionControl", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("acquireSessionControl", "sessionId", args.sessionId);
        const controllerId = typeof args.controllerId === "string" ? args.controllerId.trim() : "";
        if (controllerId.length === 0) {
            throw daemonFailure("session:owner", "controller-id-required", 400,
                "acquireSessionControl requires a non-empty controllerId.", { workspaceId, sessionId });
        }
        const session = await this.readSession({ workspaceId, identity: { id: sessionId } });
        if (session === null) throw daemonFailure("session:owner", "session-not-found", 404,
            `Session ${sessionId} does not belong to workspace ${workspaceId}.`, { workspaceId, sessionId });
        return this.#controlLeases.acquire(this.#db, {
            workspaceId,
            sessionId,
            controllerId,
            owner: args.owner,
            interactive: args.interactive,
            tools: args.tools,
        });
    }

    async releaseSessionControl(args: {
        readonly controllerId: string;
        readonly workspaceId?: number;
        readonly sessionId?: number;
    }): Promise<void> {
        const controllerId = typeof args.controllerId === "string" ? args.controllerId.trim() : "";
        if (controllerId.length === 0) return;
        const workspaceId = args.workspaceId === undefined ? undefined : ClientInput.assertId("releaseSessionControl", "workspaceId", args.workspaceId);
        const sessionId = args.sessionId === undefined ? undefined : ClientInput.assertId("releaseSessionControl", "sessionId", args.sessionId);
        await this.#controlLeases.release(this.#db, {
            controllerId,
            ...(workspaceId === undefined ? {} : { workspaceId }),
            ...(sessionId === undefined ? {} : { sessionId }),
        });
    }

    async ensureRuntimeSession(workspaceId: number): Promise<number> {
        const checked = ClientInput.assertId("session.ensure-runtime", "workspaceId", workspaceId);
        if (await this.#db.envelope_get_workspace.get({ id: checked }) === undefined) {
            throw daemonFailure("session:owner", "workspace-not-found", 404, `Workspace ${checked} does not exist.`);
        }
        return RuntimeSession.ensure(this.#db, checked);
    }

    async listWorkspaces(query: { readonly archived?: boolean } = {}): Promise<Array<{
        readonly id: number;
        readonly name: string;
        readonly projectRoot: string | null;
        readonly projectLabel: string | null;
        readonly createdAt: string;
        readonly archivedAt: string | null;
    }>> {
        const archived = query.archived === undefined ? undefined : ClientInput.assertFlag("workspace.list", "archived", query.archived);
        return (await Envelope.listWorkspaces(this.#db, archived)).map((row) => ({
            id: row.id,
            name: row.name,
            projectRoot: row.project_root,
            projectLabel: this.#projectLabel(row.project_root),
            createdAt: row.created_at,
            archivedAt: row.archived_at,
        }));
    }

    async listSessions(
        workspaceId: number,
        query: ApplicationSessionQuery = {},
    ): Promise<ApplicationSessionProjection[]> {
        const origin = query.origin;
        if (origin !== undefined && !["model", "client", "_plurnk"].includes(origin)) {
            throw daemonFailure(
                "daemon:session",
                "origin-invalid",
                400,
                `Session origin '${origin}' is invalid.`,
                { origin, retryable: false },
            );
        }
        const parentSessionId = query.parentSessionId === undefined
            ? undefined
            : query.parentSessionId === null
                ? null
                : ClientInput.assertId("workspace.sessions", "parentSessionId", query.parentSessionId);
        const archived = query.archived === undefined ? undefined : ClientInput.assertFlag("workspace.sessions", "archived", query.archived);
        // {§methods-workspace-create} — an omitted parent filter must stay absent:
        // the envelope keys the filter on the property's presence, not its value.
        return await Envelope.listSessionsForWorkspace(
            this.#db,
            ClientInput.assertId("workspace.sessions", "workspaceId", workspaceId),
            {
                ...(origin === undefined ? {} : { origin }),
                ...(parentSessionId === undefined ? {} : { parentSessionId }),
                ...(archived === undefined ? {} : { archived }) },
        );
    }

    async readSession(args: {
        workspaceId: number;
        identity: ApplicationSessionIdentity;
    }): Promise<ApplicationSessionProjection | null> {
        const workspaceId = ClientInput.assertId("session.read", "workspaceId", args.workspaceId);
        const hasId = Object.hasOwn(args.identity, "id");
        const hasName = Object.hasOwn(args.identity, "name");
        if (hasId === hasName) {
            throw daemonFailure(
                "daemon:session",
                "identity-invalid",
                400,
                "Session observation requires exactly one id or name.",
                { retryable: false },
            );
        }
        type Row = Omit<ApplicationSessionProjection, "createdAt" | "archivedAt" | "lifecycle" | "capabilityScope" | "workloadSubject" | "visibility"> & {
            workspace_id: number;
            created_at: string;
            archived_at: string | null;
            provider_identity?: string;
            capability_scope?: string | null;
            visibility?: string;
            loopObservations: string;
        };
        // {§session-scheme} — a lookup is no minting door: it resolves any name a listing returns,
        // the runtime session's `_plurnk` among them.
        const row = hasId
            ? await this.#db.envelope_get_session_by_id.get<Row>({
                id: ClientInput.assertId("session.read", "id", args.identity.id) })
            : await this.#db.envelope_get_session_by_name.get<Row>({
                workspace_id: workspaceId,
                name: ClientInput.assertOptionalName("session.read", "name", args.identity.name)! });
        if (row === undefined || row.workspace_id !== workspaceId) return null;
        const { workspace_id: _workspaceId, ...projection } = projectSessionRow(row);
        return projection;
    }

    // {§methods-workspace-create}
    async sessionAccounting(args: { workspaceId: number; sessionId: number }): Promise<ProviderAccounting> {
        const workspaceId = ClientInput.assertId("session.accounting", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.accounting", "sessionId", args.sessionId);
        await this.assertSessionOwned(workspaceId, sessionId);
        return this.#engine().sessionAccounting(sessionId);
    }

    // {§methods-workspace-create}
    async sessionGauge(args: { workspaceId: number; sessionId: number }): Promise<ApplicationGauge> {
        const workspaceId = ClientInput.assertId("session.gauge", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.gauge", "sessionId", args.sessionId);
        await this.assertSessionOwned(workspaceId, sessionId);
        const latest = await this.#db.application_latest_packet_loop.get<{ id: number }>({ session_id: sessionId });
        if (latest === undefined) return { curationWeight: null, curationBudget: null, contextTokens: null, contextCapacity: null };
        return Engine.clientGauge(await this.#engine().loopGauge(latest.id));
    }

    async listSessionLoops(args: {
        workspaceId: number;
        sessionId: number;
    }): Promise<ApplicationLoopProjection[]> {
        const workspaceId = ClientInput.assertId("session.loops", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.loops", "sessionId", args.sessionId);
        await this.assertSessionOwned(workspaceId, sessionId);
        const rows = await this.#db.application_list_session_loops.all<{
            id: number;
            sessionId: number;
            sequence: number;
            status: number;
            prompt: string;
            promptSource: string | null;
            claimedAt: string | null;
            terminatedAt: string | null;
            terminalResult: string | null;
            packetCount: number;
            waitUntil: number | null;
            invocationSessionId: number | null;
            invocation: string | null;
        }>({ session_id: sessionId });
        return rows.map((row) => ({
            id: row.id,
            sessionId: row.sessionId,
            sequence: row.sequence,
            status: row.status,
            prompt: row.prompt,
            promptSource: row.promptSource,
            claimedAt: row.claimedAt,
            terminatedAt: row.terminatedAt,
            packetCount: row.packetCount,
            waitUntil: row.waitUntil,
            invocation: row.invocation === null || row.invocationSessionId === null ? null : { sessionId: row.invocationSessionId, address: row.invocation },
            // {§db-migrations}: a stored result is chapter 3's (`loops_terminal_result_contract`); it is parsed, not re-asserted.
            terminalResult: row.terminalResult === null ? null : Results.fromRow(row.terminalResult) }));
    }

    // {§methods-workspace-create} The places of the daemon, of one workspace, or of one session, with what waits there.
    async readSessionOverview(args: {
        readonly workspaceId?: number;
        readonly sessionId?: number;
        readonly limit: number;
        readonly excerptChars: number;
    }): Promise<ApplicationSessionOverview> {
        const workspaceId = args.workspaceId === undefined ? null : ClientInput.assertId("session.overview", "workspaceId", args.workspaceId);
        const sessionId = args.sessionId === undefined ? null : ClientInput.assertId("session.overview", "sessionId", args.sessionId);
        const { limit, excerptChars } = args;
        if (!isSafeInteger(limit) || limit < 1 || !isSafeInteger(excerptChars) || excerptChars < 1) {
            throw new TypeError("readSessionOverview takes a positive limit and excerpt length.");
        }
        if (workspaceId !== null && await this.#db.envelope_get_workspace.get<{ id: number }>({ id: workspaceId }) === undefined) {
            throw daemonFailure("daemon:workspace", "workspace-not-found", 404, `Workspace ${workspaceId} does not exist.`, { workspaceId });
        }
        const engine = this.#engine();
        return await SessionOverview.read(this.#db, {
            workspaceId,
            sessionId,
            limit,
            excerptChars,
            projectLabel: (projectRoot) => this.#projectLabel(projectRoot),
            // {§acp-status-descendants} The gates the status tree counts: open review proposals and client interactions.
            pending: async (id) => {
                const [proposals, interactions] = await Promise.all([
                    engine.pendingProposals(id),
                    engine.pendingClientInteractions(id),
                ]);
                return {
                    proposals: proposals.filter((proposal) => proposal.disposition.decision === "review"),
                    interactions,
                };
            },
        });
    }

    listPrompts(workspaceId: number, limit?: number, sessionId?: number): Promise<string[]> {
        const checkedWorkspaceId = ClientInput.assertId("workspace.prompts", "workspaceId", workspaceId);
        const checkedLimit = ClientInput.assertLimit("workspace.prompts", limit);
        const checkedSessionId = sessionId === undefined ? null : ClientInput.assertId("workspace.prompts", "sessionId", sessionId);
        return Envelope.listPromptsForWorkspace(this.#db, checkedWorkspaceId, checkedLimit ?? Knob.integer("PLURNK_SERVICE_PROMPTS_PAGE", 1), checkedSessionId);
    }

    // {§methods-workspace-create}: the module owns protocol decoding; core validates the typed seam
    // inputs and owns the envelope, its reserved-name + name-uniqueness invariants,
    // membership resolution and the xyz.plurnk.workspace.created emit. No connection state
    // (which client is on which workspace) lives here — that's the module's.
    async createWorkspace(args: {
        name?: string;
        projectRoot?: string | null;
        config?: Readonly<Record<string, string | { readonly value: string; readonly secret?: boolean }>>;
        client?: string;
    }): Promise<ClientEnvelope> {
        // The seam fails hard on malformed semantic input so every module inherits one wall:
        // canonical workspace config ({§operator-config-workspace-settings}), optional client id, and absolute projectRoot.
        const explicit = ClientInput.assertOptionalWorkspaceName("workspace.create", "name", args.name);
        const projectRoot = ClientInput.assertProjectRoot("workspace.create", args.projectRoot);
        await ProjectRootPolicy.assertAdmitted(projectRoot, process.env, this.#hostPaths.home);
        const client = ClientInput.assertOptionalClient("workspace.create", args.client);
        const parsedConfig = await this.#parseWorkspaceConfig(args.config);
        // {§execution-output-identity} — with a project root and no name, project_root selects an existing
        // workspace for that folder when one exists; otherwise the new workspace defaults its name to the
        // root with the daemon's home abbreviated to `~`.
        const derived = explicit === undefined && projectRoot !== null ? this.#hostPaths.abbreviateUserPath(projectRoot) : undefined;
        const selected = async (): Promise<ClientEnvelope | undefined> => {
            if (explicit !== undefined || projectRoot === null) return undefined;
            const existing =
                (await this.#db.envelope_get_workspace_by_project_root.get<{ id: number; archived_at: string | null }>({ project_root: projectRoot })) ??
                (derived !== undefined ? await this.#db.envelope_get_workspace_by_name.get<{ id: number; archived_at: string | null }>({ name: derived }) : undefined);
            if (existing === undefined) return undefined;
            const existingEnvelope = await Envelope.attachToWorkspace(this.#db, existing.id);
            await ProjectRootPolicy.assertAdmitted(existingEnvelope.projectRoot, process.env, this.#hostPaths.home);
            // {§machine-processes} Creating by the folder selects an archived workspace and unarchives it.
            if (existing.archived_at !== null) await this.setWorkspaceArchived({ workspaceId: existing.id, archived: false });
            return this.#labelled(existingEnvelope);
        };
        return observed( // {§observability-boundary}
            "workspace.create",
            {},
            async (span) => {
                const already = await selected();
                if (already !== undefined) {
                    span.setAttribute("workspace.id", already.workspaceId);
                    return already;
                }
                await this.#storageAccounting?.()?.assertWriteAdmitted({ operation: "workspace.create" });
                let envelope: ClientEnvelope;
                try {
                    envelope = this.#labelled(await Envelope.createClientEnvelope(this.#db, { name: explicit ?? derived, projectRoot, client, config: parsedConfig.plain }));
                } catch (error) {
                    // A concurrent default launch created it first: select what it created.
                    const raced = derived !== undefined ? await selected() : undefined;
                    if (raced === undefined) throw error;
                    span.setAttribute("workspace.id", raced.workspaceId);
                    return raced;
                }
                if (parsedConfig.secrets.size > 0) {
                    await this.#writeWorkspaceSecrets?.(envelope.workspaceId, parsedConfig.secrets);
                }
                span.setAttribute("workspace.id", envelope.workspaceId);
                this.#broadcast("all", "xyz.plurnk.workspace.created", { id: envelope.workspaceId, name: envelope.workspaceName, projectRoot: envelope.projectRoot, projectLabel: envelope.projectLabel });
                return envelope;
            },
        );
    }

    // {§methods-workspace-create} Selection resolves by exactly one selector: workspaceId, name, or projectRoot.
    async attachWorkspace(args: Parameters<ApplicationPort["attachWorkspace"]>[0]): Promise<ClientEnvelope> {
        const selectors = (["workspaceId", "name", "projectRoot"] as const).filter((key) => Object.hasOwn(args, key));
        if (selectors.length !== 1 || args[selectors[0]] == null) {
            throw daemonFailure("daemon:workspace", "identity-invalid", 400,
                "Workspace selection requires exactly one ID, name or project root.", { retryable: false });
        }
        if (Object.hasOwn(args, "workspaceId")) {
            const workspaceId = ClientInput.assertId("workspace.attach", "workspaceId", args.workspaceId);
            const envelope = await Envelope.attachToWorkspace(this.#db, workspaceId);
            await ProjectRootPolicy.assertAdmitted(envelope.projectRoot, process.env, this.#hostPaths.home);
            return this.#labelled(envelope);
        }
        if (Object.hasOwn(args, "projectRoot")) {
            const projectRoot = ClientInput.assertProjectRoot("workspace.attach", args.projectRoot)!;
            await ProjectRootPolicy.assertAdmitted(projectRoot, process.env, this.#hostPaths.home);
            const existing = await this.#db.envelope_get_workspace_by_project_root.get<{ id: number }>({ project_root: projectRoot });
            if (existing === undefined) {
                throw daemonFailure("daemon:workspace", "workspace-not-found", 404,
                    `Workspace for project root ${JSON.stringify(projectRoot)} does not exist.`, { projectRoot });
            }
            const envelope = await Envelope.attachToWorkspace(this.#db, existing.id);
            await ProjectRootPolicy.assertAdmitted(envelope.projectRoot, process.env, this.#hostPaths.home);
            return this.#labelled(envelope);
        }
        const name = ClientInput.assertOptionalName("workspace.attach", "name", args.name)!;
        const existing = await this.#db.envelope_get_workspace_by_name.get<{ id: number }>({ name });
        if (existing === undefined) {
            throw daemonFailure("daemon:workspace", "workspace-not-found", 404,
                `Workspace ${JSON.stringify(name)} does not exist.`, { name });
        }
        const envelope = await Envelope.attachToWorkspace(this.#db, existing.id);
        await ProjectRootPolicy.assertAdmitted(envelope.projectRoot, process.env, this.#hostPaths.home);
        return this.#labelled(envelope);
    }

    // {§session-external-reference} The adapter interprets the key; core retains its target by identity.
    async readSessionReference(args: Parameters<ApplicationPort["readSessionReference"]>[0]): Promise<Awaited<ReturnType<ApplicationPort["readSessionReference"]>>> {
        return SessionReferences.read(this.#db, args);
    }

    async ensureSessionReference(args: Parameters<ApplicationPort["ensureSessionReference"]>[0]): Promise<Awaited<ReturnType<ApplicationPort["ensureSessionReference"]>>> {
        const { binding, created } = await SessionReferences.ensure(this.#db, args);
        if (created) {
            const env = await this.attachWorkspace(binding);
            this.#broadcast("all", "xyz.plurnk.workspace.created", { id: env.workspaceId, name: env.workspaceName, projectRoot: env.projectRoot, projectLabel: env.projectLabel });
            await this.announceSessionCreated(binding.workspaceId, binding.sessionId);
        }
        return binding;
    }

    async bindSessionReference(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly namespace: string;
        readonly reference: string;
    }): Promise<{ readonly workspaceId: number; readonly sessionId: number }> {
        const workspaceId = ClientInput.assertId("session.reference.bind", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.reference.bind", "sessionId", args.sessionId);
        const namespace = ClientInput.assertName("session.reference.bind", "namespace", args.namespace);
        const reference = ClientInput.assertReferenceKey("session.reference.bind", "reference", args.reference);
        await this.#sessionModels().assertModelSession(workspaceId, sessionId);
        const outcome = await SessionReferences.bind(this.#db, { workspaceId, sessionId, namespace, reference });
        if (outcome.status === "conflict") {
            throw daemonFailure(
                "daemon:session",
                "reference-conflict",
                409,
                `Session reference '${namespace}:${reference}' is already bound to session ${outcome.binding.sessionId} in workspace ${outcome.binding.workspaceId}.`,
                {
                    namespace,
                    reference,
                    workspaceId: outcome.binding.workspaceId,
                    sessionId: outcome.binding.sessionId,
                    recovery: "Unbind the existing reference first or choose a distinct reference.",
                    retryable: false,
                },
            );
        }
        return outcome.binding;
    }

    async unbindSessionReference(args: { readonly namespace: string; readonly reference: string }): Promise<boolean> {
        const namespace = ClientInput.assertName("session.reference.unbind", "namespace", args.namespace);
        const reference = ClientInput.assertReferenceKey("session.reference.unbind", "reference", args.reference);
        return SessionReferences.unbind(this.#db, { namespace, reference });
    }

    async announceSessionCreated(workspaceId: number, sessionId: number): Promise<void> {
        const [envelope, session] = await Promise.all([
            Envelope.attachToWorkspace(this.#db, workspaceId),
            this.readSession({ workspaceId, identity: { id: sessionId } }),
        ]);
        if (session === null) return;
        const labelled = this.#labelled(envelope);
        // {§notifications}
        this.#broadcast({ workspaceId }, "xyz.plurnk.session.created", {
            id: session.id,
            workspaceId: labelled.workspaceId,
            workspaceName: labelled.workspaceName,
            projectRoot: labelled.projectRoot,
            projectLabel: labelled.projectLabel,
            name: session.name,
            parentSessionId: session.parentSessionId,
            origin: session.origin,
            kind: session.kind,
            lifecycle: session.lifecycle,
            ...(session.persona != null ? { persona: session.persona } : {}),
            ...(session.visibility !== undefined ? { visibility: session.visibility } : {}),
            ...(session.capabilityScope !== undefined ? { capabilityScope: session.capabilityScope } : {}),
        });
    }

    async listSessionReferences({ workspaceId, sessionId, namespace }: Parameters<ApplicationPort["listSessionReferences"]>[0]): Promise<string[]> {
        await this.assertSessionOwned(workspaceId, sessionId);
        return (await this.#db.session_reference_list.all<{ reference: string }>({ namespace, session_id: sessionId })).map(({ reference }) => reference);
    }

    async renameWorkspace(workspaceId: number, name: string): Promise<{ id: number; name: string }> {
        const checkedWorkspaceId = ClientInput.assertId("workspace.rename", "workspaceId", workspaceId);
        const checkedName = ClientInput.assertOptionalWorkspaceName("workspace.rename", "name", name);
        if (checkedName === undefined) throw new Error("ClientInput.assertOptionalWorkspaceName accepted a required name as undefined");
        const renamed = { id: checkedWorkspaceId, name: await Envelope.updateWorkspaceName(this.#db, checkedWorkspaceId, checkedName) };
        // {§notifications}
        this.#broadcast({ workspaceId: checkedWorkspaceId }, "xyz.plurnk.workspace.renamed", renamed);
        return renamed;
    }

    // {§methods-workspace-create} {§machine-processes}
    async setWorkspaceArchived(args: { readonly workspaceId: number; readonly archived: boolean }): Promise<ApplicationWorkspaceArchiving> {
        const workspaceId = ClientInput.assertId("workspace.archived", "workspaceId", args.workspaceId);
        const archived = ClientInput.assertFlag("workspace.archived", "archived", args.archived);
        const { archiving, changed } = await Places.setWorkspaceArchived(this.#db, (id) => this.#placeGates(id), workspaceId, archived);
        // {§notifications}
        if (changed) this.#broadcast({ workspaceId }, "xyz.plurnk.workspace.archived", archiving);
        return archiving;
    }

    // {§methods-workspace-create} {§machine-processes}
    async setSessionArchived(args: { readonly workspaceId: number; readonly sessionId: number; readonly archived: boolean }): Promise<ApplicationSessionArchiving> {
        const workspaceId = ClientInput.assertId("session.archived", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.archived", "sessionId", args.sessionId);
        const archived = ClientInput.assertFlag("session.archived", "archived", args.archived);
        const archiving = await Places.setSessionArchived(this.#db, (id) => this.#placeGates(id), workspaceId, sessionId, archived);
        // {§notifications}
        if (archiving.sessionIds.length > 0) this.#broadcast({ workspaceId }, "xyz.plurnk.session.archived", archiving);
        return archiving;
    }

    // {§methods-workspace-create} {§machine-processes} {§storage-quota}
    async deleteWorkspace(args: {
        readonly workspaceId: number;
        readonly deleteFiles?: boolean;
    }): Promise<ApplicationWorkspaceDeletion> {
        const workspaceId = ClientInput.assertId("workspace.delete", "workspaceId", args.workspaceId);
        const requestedDeleteFiles = args.deleteFiles === undefined
            ? undefined
            : ClientInput.assertFlag("workspace.delete", "deleteFiles", args.deleteFiles);

        // Validate file-deletion policy before mutating DB rows or stateDir ({§storage-quota}).
        const existingRow = await this.#db.envelope_get_workspace.get<{ project_root: string | null }>({ id: workspaceId });
        let isConfinedSubdir = false;
        let isProtectedRoot = false;
        if (existingRow !== undefined && existingRow.project_root !== null) {
            const rootPolicy = ProjectRootPolicy.parse(process.env, this.#hostPaths.home);
            const resolvedRoot = resolve(existingRow.project_root);
            const resolvedHome = resolve(this.#hostPaths.home);
            const [realRoot, realHome] = await Promise.all([
                realpath(existingRow.project_root).catch(() => resolvedRoot),
                realpath(this.#hostPaths.home).catch(() => resolvedHome),
            ]);
            isProtectedRoot =
                resolvedRoot === "/"
                || realRoot === "/"
                || resolvedRoot === resolvedHome
                || realRoot === realHome;
            if (rootPolicy.mode === "confined" && await ProjectRootPolicy.isWithinDirectory(rootPolicy.base, existingRow.project_root)) {
                const realBase = await realpath(rootPolicy.base).catch(() => resolve(rootPolicy.base));
                isConfinedSubdir = realRoot !== realBase;
            }
            if (requestedDeleteFiles === true) {
                if (isProtectedRoot) {
                    throw daemonFailure(
                        "daemon:workspace",
                        "delete-files-forbidden",
                        403,
                        "Refusing to delete '/' or the user home directory.",
                        { workspaceId, retryable: false },
                    );
                }
                if (rootPolicy.mode === "none" || (rootPolicy.mode === "confined" && !isConfinedSubdir)) {
                    throw daemonFailure(
                        "daemon:workspace",
                        "delete-files-confined",
                        403,
                        "Operator policy permits deleting workspace files only for confined subdirectories inside the project root base.",
                        { workspaceId, retryable: false },
                    );
                }
            }
        }

        const storage = this.#storageAccounting?.();
        const bytesBefore = storage === null || storage === undefined
            ? undefined
            : (await storage.status({ refresh: true, autoReclaimOnPressure: false })).usedBytes;
        const stateDir = await this.#workspaceStorage?.existingWorkspaceDirectory(workspaceId) ?? null;
        if (this.#evictWorkspace !== undefined) {
            const evicted = await this.#evictWorkspace(workspaceId);
            if (!evicted) {
                throw daemonFailure(
                    "daemon:workspace",
                    "live-work",
                    409,
                    `Workspace ${workspaceId} holds active capability leases.`,
                    { workspaceId, recovery: "Settle active operations, then delete it.", retryable: false },
                );
            }
        }
        const deleted = await Places.deleteWorkspace(this.#db, (id) => this.#placeGates(id), workspaceId);
        this.#engine().evictWorkspaceCaches(workspaceId);
        await this.#workspaceStorage?.removeDirectory(stateDir);

        let deletedFiles = false;
        if (deleted.projectRoot !== null) {
            const shouldDeleteFiles = requestedDeleteFiles ?? isConfinedSubdir;
            if (shouldDeleteFiles && !isProtectedRoot) {
                await rm(deleted.projectRoot, { recursive: true, force: true });
                deletedFiles = true;
            }
        }

        const reclaimed = storage === null || storage === undefined
            ? { reclaimedBytes: 0 }
            : await storage.collectAfterDeletion(undefined, bytesBefore);
        const result: ApplicationWorkspaceDeletion = {
            id: deleted.id,
            name: deleted.name,
            deletedFiles,
            reclaimedBytes: reclaimed.reclaimedBytes,
        };
        this.clearWorkspaceControlLeases(workspaceId);
        // {§notifications}
        this.#broadcast("all", "xyz.plurnk.workspace.deleted", result);
        return result;
    }

    // {§methods-workspace-create} {§machine-processes}
    async deleteSession(args: { readonly workspaceId: number; readonly sessionId: number }): Promise<ApplicationSessionDeletion> {
        const workspaceId = ClientInput.assertId("session.delete", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.delete", "sessionId", args.sessionId);
        const storage = this.#storageAccounting?.();
        const bytesBefore = storage === null || storage === undefined
            ? undefined
            : (await storage.status({ workspaceId, refresh: true, autoReclaimOnPressure: false })).usedBytes;
        const deletion = await Places.deleteSession(this.#db, (id) => this.#placeGates(id), workspaceId, sessionId);
        for (const removedId of deletion.sessionIds) {
            this.#explicitVisibilitySessions.delete(removedId);
            this.clearSessionControlLeases(workspaceId, removedId);
        }
        const reclaimed = storage === null || storage === undefined
            ? null
            : await storage.collectAfterDeletion(workspaceId, bytesBefore);
        const result: ApplicationSessionDeletion = reclaimed === null
            ? deletion
            : { ...deletion, reclaimedBytes: reclaimed.reclaimedBytes };
        // {§notifications}
        if (result.sessionIds.length > 0) this.#broadcast({ workspaceId }, "xyz.plurnk.session.deleted", result);
        return result;
    }

    // {§methods-workspace-create} {§machine-processes}
    async setSessionTitle(args: { readonly workspaceId: number; readonly sessionId: number; readonly title: string }): Promise<ApplicationSessionTitling> {
        const workspaceId = ClientInput.assertId("session.title", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.title", "sessionId", args.sessionId);
        const { titling, changed } = await Places.setSessionTitle(this.#db, workspaceId, sessionId, args.title);
        // {§notifications}
        if (changed) this.#broadcast({ workspaceId }, "xyz.plurnk.session.titled", titling);
        return titling;
    }

    // The gates a hide is refused over, as the overview counts them.
    async #placeGates(workspaceId: number): ReturnType<PlaceGates> {
        const engine = this.#engine();
        return {
            proposals: await engine.pendingProposals(workspaceId),
            questions: await engine.pendingClientInteractions(workspaceId),
        };
    }

    async resolveCascadeVisibility(workspaceId: number): Promise<SessionVisibility> {
        const raw = (await WorkspaceConfig.readEffectiveKey(this.#db, workspaceId, "PLURNK_SESSION_VISIBILITY"))?.trim();
        if (raw === undefined || raw.length === 0) return "workspace";
        if (!isSessionVisibility(raw)) {
            throw new ConfigurationError(
                "PLURNK_SESSION_VISIBILITY",
                `PLURNK_SESSION_VISIBILITY must be one of ${SESSION_VISIBILITIES.join(", ")}; got ${JSON.stringify(raw)}.`,
            );
        }
        return raw;
    }

    async readSessionVisibilityOverride(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<SessionVisibility | null> {
        const [{ visibility }, cascade] = await Promise.all([
            this.readSessionVisibility(args),
            this.resolveCascadeVisibility(args.workspaceId),
        ]);
        if (this.#explicitVisibilitySessions.has(args.sessionId) || visibility !== cascade) {
            return visibility;
        }
        return null;
    }

    async unsetSessionVisibilityOverride(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<boolean> {
        const workspaceId = ClientInput.assertId("session.config.unset", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.config.unset", "sessionId", args.sessionId);
        await this.#sessionModels().assertModelSession(workspaceId, sessionId);
        const [{ visibility: current }, cascade] = await Promise.all([
            this.readSessionVisibility({ workspaceId, sessionId }),
            this.resolveCascadeVisibility(workspaceId),
        ]);
        const hadExplicit = this.#explicitVisibilitySessions.delete(sessionId);
        const changed = current !== cascade;
        if (!hadExplicit && !changed) return false;
        if (changed) {
            await this.#db.session_visibility_update.get({
                workspace_id: workspaceId,
                id: sessionId,
                visibility: cascade,
            });
            await this.#personaPolicyChanged?.(sessionId, { visibility: cascade });
        }
        return true;
    }

    async readSessionVisibility(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
    }): Promise<{ readonly visibility: SessionVisibility }> {
        const workspaceId = ClientInput.assertId("session.visibility.get", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.visibility.get", "sessionId", args.sessionId);
        await this.#sessionModels().assertModelSession(workspaceId, sessionId);
        const row = await this.#db.session_visibility_read.get<{ visibility: string }>({
            workspace_id: workspaceId,
            id: sessionId,
        });
        return {
            visibility: isSessionVisibility(row?.visibility) ? row.visibility : "workspace",
        };
    }

    async setSessionVisibility(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly visibility: SessionVisibility;
    }): Promise<{ readonly visibility: SessionVisibility }> {
        const workspaceId = ClientInput.assertId("session.visibility.set", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.visibility.set", "sessionId", args.sessionId);
        await this.#sessionModels().assertModelSession(workspaceId, sessionId);
        if (!isSessionVisibility(args.visibility)) {
            throw daemonFailure(
                "daemon:input",
                "visibility-invalid",
                400,
                `Session visibility must be one of ${SESSION_VISIBILITIES.join(", ")}; got ${JSON.stringify(args.visibility)}.`,
                { field: "visibility", allowedValues: [...SESSION_VISIBILITIES], retryable: false },
            );
        }
        await this.#db.session_visibility_update.get({
            workspace_id: workspaceId,
            id: sessionId,
            visibility: args.visibility,
        });
        this.#explicitVisibilitySessions.add(sessionId);
        await this.#personaPolicyChanged?.(sessionId, { visibility: args.visibility });
        return { visibility: args.visibility };
    }

    async attenuateSessionCapabilityScope(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly capabilityScope: readonly string[] | null;
    }): Promise<{ readonly capabilityScope: readonly string[] | null }> {
        const workspaceId = ClientInput.assertId("session.capability.attenuate", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.capability.attenuate", "sessionId", args.sessionId);
        await this.#sessionModels().assertModelSession(workspaceId, sessionId);
        if (args.capabilityScope !== null && !Array.isArray(args.capabilityScope)) {
            throw daemonFailure(
                "session:capability",
                "capability-scope-invalid",
                400,
                "capabilityScope must be null or an array of capability scope tokens.",
                { workspaceId, sessionId, retryable: false },
            );
        }
        const normalized = normalizeSessionCapabilityScope(args.capabilityScope);
        if (!normalized.ok) {
            throw daemonFailure(
                "session:capability",
                "capability-scope-invalid",
                400,
                `Invalid session capability scope(s): ${normalized.malformedScopes.join(", ")}.`,
                { workspaceId, sessionId, malformedScopes: [...normalized.malformedScopes], retryable: false },
            );
        }
        const existing = await this.readSession({ workspaceId, identity: { id: sessionId } });
        const currentScope: SessionCapabilityScope = existing?.capabilityScope ?? null;
        if (!isSessionCapabilitySubset(normalized.scope, currentScope)) {
            throw daemonFailure(
                "daemon:session",
                "capability-escalation-forbidden",
                403,
                "Session capability scope can only be attenuated to a subset of its current ceiling.",
                {
                    workspaceId,
                    sessionId,
                    currentCapabilityScope: currentScope,
                    requestedCapabilityScope: normalized.scope,
                    retryable: false,
                },
            );
        }
        await this.#db.session_capability_scope_update.get({
            workspace_id: workspaceId,
            id: sessionId,
            capability_scope: serializeSessionCapabilityScope(normalized.scope),
        });
        await this.#personaPolicyChanged?.(sessionId, { capabilityScope: normalized.scope });
        return { capabilityScope: normalized.scope };
    }

    // {§methods-workspace-create}: a fresh session is model-origin, with an empty private log.
    // {§machine-processes} Sessions have independent histories within a shared workspace.
    async createSession(args: ApplicationSessionCreation): Promise<{ sessionId: number; sessionName: string }> {
        const workspaceId = ClientInput.assertId("session.create", "workspaceId", args.workspaceId);
        const name = ClientInput.assertOptionalSessionName("session.create", "name", args.name);
        let requestedVisibility: SessionVisibility | undefined;
        if (args.visibility !== undefined) {
            if (!isSessionVisibility(args.visibility)) {
                throw daemonFailure(
                    "daemon:input",
                    "visibility-invalid",
                    400,
                    `Session visibility must be one of ${SESSION_VISIBILITIES.join(", ")}; got ${JSON.stringify(args.visibility)}.`,
                    { field: "visibility", allowedValues: [...SESSION_VISIBILITIES], retryable: false },
                );
            }
            requestedVisibility = args.visibility;
        }
        const workspace = await this.#db.envelope_get_workspace.get<{ id: number }>({ id: workspaceId });
        if (workspace === undefined) {
            throw daemonFailure(
                "daemon:workspace",
                "workspace-not-found",
                404,
                `Workspace ${workspaceId} does not exist.`,
                { workspaceId },
            );
        }
        await this.#storageAccounting?.()?.assertWriteAdmitted({ workspaceId, operation: "session.create" });
        const parentSessionId = args.parentSessionId === undefined ? undefined : ClientInput.assertId("session.create", "parentSessionId", args.parentSessionId);
        let parentScope: SessionCapabilityScope = null;
        if (parentSessionId !== undefined) {
            if (args.owner !== undefined) throw daemonFailure("session:owner", "child-owner-inherited", 400,
                "A child inherits its parent's owner.", { workspaceId, parentSessionId });
            const parent = await this.readSession({ workspaceId, identity: { id: parentSessionId } });
            if (parent === null) throw daemonFailure("session:owner", "session-not-found", 404,
                `Parent session ${parentSessionId} does not belong to workspace ${workspaceId}.`, { workspaceId, parentSessionId });
            parentScope = parent.capabilityScope ?? null;
        } else if (args.owner !== undefined) {
            await SessionOwners.registered(this.#db, workspaceId, args.owner);
        }
        let resolvedCapabilityScope: SessionCapabilityScope | undefined;
        if (args.capabilityScope !== undefined) {
            const normalized = normalizeSessionCapabilityScope(args.capabilityScope);
            if (!normalized.ok) {
                throw daemonFailure(
                    "session:capability",
                    "capability-scope-invalid",
                    400,
                    `Invalid session capability scope(s): ${normalized.malformedScopes.join(", ")}.`,
                    { workspaceId, malformedScopes: [...normalized.malformedScopes], retryable: false },
                );
            }
            if (!isSessionCapabilitySubset(normalized.scope, parentScope)) {
                throw daemonFailure(
                    "session:capability",
                    "insufficient-scope",
                    403,
                    "Requested child session scopes exceed the parent session's capability envelope.",
                    { workspaceId, ...(parentSessionId === undefined ? {} : { parentSessionId }), retryable: false },
                );
            }
            resolvedCapabilityScope = normalized.scope;
        } else if (parentSessionId !== undefined) {
            resolvedCapabilityScope = parentScope;
        }
        let matchedPersona: ApplicationPersonaProjection | null = null;
        if (args.persona !== undefined && args.persona !== null) {
            const personaName = ClientInput.assertOptionalName("session.create", "persona", args.persona);
            if (personaName !== undefined) {
                matchedPersona = (await this.#resolvePersona?.(workspaceId, personaName)) ?? null;
                if (matchedPersona === null) {
                    throw daemonFailure(
                        "daemon:persona",
                        "persona-not-found",
                        404,
                        `Persona '${personaName}' does not exist or is disabled in workspace ${workspaceId}.`,
                        { workspaceId, persona: personaName, retryable: false },
                    );
                }
            }
        } else if (args.persona === undefined && parentSessionId === undefined) {
            // {§persona-discovery} {§operator-config-precedence}: seed root sessions from PLURNK_PERSONA when enabled;
            // explicit `persona: null` opts out, and a disabled/removed default degrades cleanly to null.
            const defaultPersona = (await WorkspaceConfig.readEffectiveKey(this.#db, workspaceId, "PLURNK_PERSONA"))?.trim() ?? "";
            if (defaultPersona.length > 0 && defaultPersona !== "none") {
                matchedPersona = (await this.#resolvePersona?.(workspaceId, defaultPersona)) ?? null;
            }
        }
        if (matchedPersona?.scopes !== undefined) {
            const personaScope = normalizeSessionCapabilityScope(matchedPersona.scopes);
            if (!personaScope.ok) {
                throw daemonFailure(
                    "session:capability",
                    "capability-scope-invalid",
                    400,
                    `Invalid persona capability scope(s): ${personaScope.malformedScopes.join(", ")}.`,
                    { workspaceId, persona: matchedPersona.name, malformedScopes: [...personaScope.malformedScopes], retryable: false },
                );
            }
            resolvedCapabilityScope = intersectSessionCapabilityScopes(
                personaScope.scope,
                resolvedCapabilityScope ?? parentScope,
            );
        }
        const resolvedVisibility: SessionVisibility =
            requestedVisibility
            ?? matchedPersona?.visibility
            ?? await this.resolveCascadeVisibility(workspaceId);
        let session;
        try {
            session = await Envelope.createModelSession(
                this.#db,
                workspaceId,
                name,
                parentSessionId,
                args.owner,
                matchedPersona?.name ?? null,
                resolvedCapabilityScope,
                resolvedVisibility,
            );
        }
        catch (error) {
            if (name === undefined || !(error instanceof SessionNameConflictError)) throw error;
            throw await this.#sessionNameConflict(workspaceId, name);
        }
        if (requestedVisibility !== undefined || matchedPersona?.visibility !== undefined) {
            this.#explicitVisibilitySessions.add(session.id);
        }
        if (matchedPersona !== null && (matchedPersona.model !== undefined || matchedPersona.effort !== undefined)) {
            await this.#sessionModels().applyPersonaGenerationDefaults({
                workspaceId,
                sessionId: session.id,
                ...(matchedPersona.model === undefined ? {} : { model: matchedPersona.model }),
                ...(matchedPersona.effort === undefined ? {} : { effort: matchedPersona.effort }),
            });
        }
        await this.announceSessionCreated(workspaceId, session.id);
        return { sessionId: session.id, sessionName: session.name };
    }

    async setSessionPersona(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly persona: string | null;
    }): Promise<{ readonly persona: string | null }> {
        const workspaceId = ClientInput.assertId("session.persona.set", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("session.persona.set", "sessionId", args.sessionId);
        await this.#sessionModels().assertModelSession(workspaceId, sessionId);
        const existing = await this.readSession({ workspaceId, identity: { id: sessionId } });
        const previousPersona = existing?.persona ?? null;
        if (args.persona === null) {
            await this.#db.session_persona_update.get({ workspace_id: workspaceId, id: sessionId, persona: null });
            if (previousPersona !== null) {
                await this.#personaPolicyChanged?.(sessionId, { persona: null });
            }
            return { persona: null };
        }
        const personaName = ClientInput.assertOptionalName("session.persona.set", "persona", args.persona);
        if (personaName === undefined) {
            await this.#db.session_persona_update.get({ workspace_id: workspaceId, id: sessionId, persona: null });
            if (previousPersona !== null) {
                await this.#personaPolicyChanged?.(sessionId, { persona: null });
            }
            return { persona: null };
        }
        const matched = (await this.#resolvePersona?.(workspaceId, personaName)) ?? null;
        if (matched === null) {
            throw daemonFailure(
                "daemon:persona",
                "persona-not-found",
                404,
                `Persona '${personaName}' does not exist or is disabled in workspace ${workspaceId}.`,
                { workspaceId, sessionId, persona: personaName, retryable: false },
            );
        }
        const personaChanged = previousPersona !== matched.name;
        const currentScope: SessionCapabilityScope = existing?.capabilityScope ?? null;
        let nextScope: SessionCapabilityScope = currentScope;
        let scopeChanged = false;
        if (matched.scopes !== undefined) {
            const normalizedPersonaScope = normalizeSessionCapabilityScope(matched.scopes);
            if (!normalizedPersonaScope.ok) {
                throw daemonFailure(
                    "session:capability",
                    "capability-scope-invalid",
                    400,
                    `Invalid persona capability scope(s): ${normalizedPersonaScope.malformedScopes.join(", ")}.`,
                    { workspaceId, sessionId, persona: matched.name, malformedScopes: [...normalizedPersonaScope.malformedScopes], retryable: false },
                );
            }
            const intersected = intersectSessionCapabilityScopes(currentScope, normalizedPersonaScope.scope);
            if (!isSessionCapabilitySubset(currentScope, intersected)) {
                nextScope = intersected;
                scopeChanged = true;
            }
        }
        let visibilityChanged = false;
        if (matched.visibility !== undefined) {
            const shouldApplyVisibility =
                personaChanged || (matched.visibility === "actor" && existing?.visibility !== "actor");
            if (shouldApplyVisibility) {
                if (existing?.visibility !== matched.visibility) {
                    visibilityChanged = true;
                }
                this.#explicitVisibilitySessions.add(sessionId);
            }
        }
        if (personaChanged) {
            await this.#db.session_persona_update.get({ workspace_id: workspaceId, id: sessionId, persona: matched.name });
        }
        if (scopeChanged) {
            await this.#db.session_capability_scope_update.get({
                workspace_id: workspaceId,
                id: sessionId,
                capability_scope: serializeSessionCapabilityScope(nextScope),
            });
        }
        if (visibilityChanged && matched.visibility !== undefined) {
            await this.#db.session_visibility_update.get({
                workspace_id: workspaceId,
                id: sessionId,
                visibility: matched.visibility,
            });
        }
        let policyAlreadyAnnounced = false;
        if (matched.model !== undefined || matched.effort !== undefined) {
            policyAlreadyAnnounced = await this.#sessionModels().applyPersonaGenerationDefaults({
                workspaceId,
                sessionId,
                ...(matched.model === undefined ? {} : { model: matched.model }),
                ...(matched.effort === undefined ? {} : { effort: matched.effort }),
            });
        }
        if (!policyAlreadyAnnounced && (personaChanged || scopeChanged || visibilityChanged)) {
            await this.#personaPolicyChanged?.(sessionId, {
                persona: matched.name,
                ...(scopeChanged ? { capabilityScope: nextScope } : {}),
                ...(visibilityChanged && matched.visibility !== undefined ? { visibility: matched.visibility } : {}),
            });
        }
        return { persona: matched.name };
    }

    // {§methods-workspace-create} The claim decides a name, so a request that loses it to another, at any moment, is refused alike.
    async #sessionNameConflict(workspaceId: number, name: string): Promise<Error> {
        const taken = await this.#db.envelope_get_session_by_name.get<{ id: number; origin: string }>({ workspace_id: workspaceId, name });
        return daemonFailure(
            "daemon:session",
            "name-conflict",
            409,
            `Session name '${name}' is already in use in workspace ${workspaceId}${taken === undefined ? "" : ` by a ${taken.origin} session`}.`,
            { workspaceId, name, ...(taken === undefined ? {} : { actualOrigin: taken.origin }), retryable: false },
        );
    }

    // {§session-scheme} — branch a session's log while sharing its workspace.
    // Core owns the workspace check, optional donor/cursor cut resolution, and immutable session-name admission.
    async forkSession(args: {
        workspaceId: number;
        sessionId: number;
        fromSessionId?: number;
        cursorId?: string | null;
        name?: string;
        capabilityScope?: readonly string[] | null;
        visibility?: SessionVisibility;
    }): Promise<{ sessionId: number; sessionName: string | null; parentSessionId: number; sourceSessionId?: number }> {
        const workspaceId = ClientInput.assertId("run.fork", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("run.fork", "sessionId", args.sessionId);
        const sourceSessionId = args.fromSessionId === undefined
            ? sessionId
            : ClientInput.assertId("run.fork", "fromSessionId", args.fromSessionId);
        const name = ClientInput.assertOptionalSessionName("run.fork", "name", args.name);
        if (args.visibility !== undefined && !isSessionVisibility(args.visibility)) {
            throw daemonFailure(
                "daemon:input",
                "visibility-invalid",
                400,
                `Session visibility must be one of ${SESSION_VISIBILITIES.join(", ")}; got ${JSON.stringify(args.visibility)}.`,
                { field: "visibility", allowedValues: [...SESSION_VISIBILITIES], retryable: false },
            );
        }
        // {§machine-processes} A branch is a model's: only a model session's log forks.
        await this.#sessionModels().assertModelSession(workspaceId, sessionId);
        if (sourceSessionId !== sessionId) {
            await this.#sessionModels().assertModelSession(workspaceId, sourceSessionId);
        }
        const parentSession = await this.readSession({ workspaceId, identity: { id: sessionId } });
        const donorSession = sourceSessionId === sessionId
            ? parentSession
            : await this.readSession({ workspaceId, identity: { id: sourceSessionId } });
        const parentScope: SessionCapabilityScope = parentSession?.capabilityScope ?? null;
        const donorScope: SessionCapabilityScope = donorSession?.capabilityScope ?? null;
        if (sourceSessionId !== sessionId && !isSessionCapabilitySubset(donorScope, parentScope)) {
            throw daemonFailure(
                "session:capability",
                "insufficient-scope",
                403,
                `Donor session ${sourceSessionId} holds capabilities outside session ${sessionId}'s capability envelope.`,
                { workspaceId, sessionId, sourceSessionId, retryable: false },
            );
        }
        const ceilingScope = intersectSessionCapabilityScopes(parentScope, donorScope);
        let resolvedForkScope: SessionCapabilityScope = ceilingScope;
        if (args.capabilityScope !== undefined) {
            const normalized = normalizeSessionCapabilityScope(args.capabilityScope);
            if (!normalized.ok) {
                throw daemonFailure(
                    "session:capability",
                    "capability-scope-invalid",
                    400,
                    `Invalid session capability scope(s): ${normalized.malformedScopes.join(", ")}.`,
                    { workspaceId, malformedScopes: [...normalized.malformedScopes], retryable: false },
                );
            }
            if (!isSessionCapabilitySubset(normalized.scope, ceilingScope)) {
                throw daemonFailure(
                    "session:capability",
                    "insufficient-scope",
                    403,
                    "Requested forked session scopes exceed the source session's capability envelope.",
                    { workspaceId, sessionId, sourceSessionId, retryable: false },
                );
            }
            resolvedForkScope = normalized.scope;
        }
        await this.#storageAccounting?.()?.assertWriteAdmitted({ workspaceId, operation: "session.fork" });
        let throughLogEntryId: number | null = null;
        if (args.cursorId !== undefined && args.cursorId !== null) {
            if (typeof args.cursorId !== "string" || args.cursorId.length === 0) {
                throw daemonFailure(
                    "daemon:session",
                    "cursor-invalid",
                    400,
                    "Cursor id must be a non-empty string.",
                    { workspaceId, sessionId: sourceSessionId, retryable: false },
                );
            }
            try {
                throughLogEntryId = await Fork.resolveCursorThroughId(this.#db, sourceSessionId, args.cursorId);
            } catch (error) {
                if (!(error instanceof ForkCursorInvalidError)) throw error;
                throw daemonFailure(
                    "daemon:session",
                    "cursor-invalid",
                    400,
                    error.message,
                    { workspaceId, sessionId: sourceSessionId, cursorId: error.cursorId, retryable: false },
                );
            }
        }
        let branchSessionId;
        try {
            branchSessionId = await Fork.fork(this.#db, sessionId, name, undefined, {
                sourceSessionId,
                throughLogEntryId,
                capabilityScope: resolvedForkScope,
                ...(args.visibility === undefined ? {} : { visibility: args.visibility }),
            });
        } catch (error) {
            if (name === undefined || !(error instanceof SessionNameConflictError)) throw error;
            throw await this.#sessionNameConflict(workspaceId, name);
        }
        if (args.visibility !== undefined) {
            this.#explicitVisibilitySessions.add(branchSessionId);
        }
        const branch = await this.#db.envelope_get_session_by_id.get<{ name: string }>({ id: branchSessionId });
        await this.announceSessionCreated(workspaceId, branchSessionId);
        return {
            sessionId: branchSessionId,
            sessionName: branch?.name ?? null,
            parentSessionId: sessionId,
            sourceSessionId,
        };
    }
}
