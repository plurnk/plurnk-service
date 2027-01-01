// {§mcp-module} — the MCP family beneath the shared workspace Functionality
// coordinator ({§functionality-adapter}). This module owns MCP protocol truth:
// complete connection definitions, preparation with OAuth
// continuation, tool/resource publication, catalog refresh, and teardown. The coordinator owns the lifecycle, durable workspace state, atomic
// publication, and both the client and model projections.
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readDefinition } from "./definition.ts";
import {
    isRecord,
    type Notice,
    type FunctionalityAdmission,
    type FunctionalityCaller,
    type FunctionalityDefinitionSource,
    type FunctionalityFamilyHandle,
    type FunctionalityIdentity,
    type FunctionalityOrigin,
    type FunctionalityPreparation,
    type FunctionalityPrepared,
    type McpServerDefinition,
    type WorkspaceCapabilityIdentity,
} from "@plurnk/plurnk-contracts";
import type { RuntimeRegistration } from "@plurnk/plurnk-execs";
import type { RuntimeSchemeFacet } from "@plurnk/plurnk-schemes";
import type { ContainedConfiguration, DaemonModule, FunctionalitySeam, ModuleQuiescence, ModuleSetupSeam } from "@plurnk/plurnk-modules";
import { ConfigurationError, collectConfigurationFailures } from "@plurnk/plurnk-meta";

import type ServerConnection from "./client.ts";
import type * as ClientRuntimeModule from "./client-runtime.ts";
import type { StdioWatchdog } from "./stdioWatchdog.ts";
import {
    SERVER_NAME,
    configuredDefinitions,
    httpsOnly,
    maxResponseBytes,
    mcpHosts,
    mcpPolicy,
    publicOnly,
    retryDelayMs,
    retryPacing,
    registrySettings,
    workspaceTransports,
} from "./config.ts";
import {
    OpenWorkCoordinator,
    assertWorkspaceDefinitionScope,
    matchesWorkspaceBinding,
    type StartSeam,
} from "./openWork.ts";
import McpFamilyResources from "./McpFamilyResources.ts";
import type McpResources from "./McpResources.ts";
import type { PassiveStreamSink } from "./McpResources.ts";
import GrantStore from "./grantStore.ts";
import SecretStore from "./secretStore.ts";
import {
    FAMILY,
    OWNER,
    ModuleActionError,
    actionError,
    attachmentConnection,
    bindingOf,
    errorsOf,
    objectOf,
    statusOf,
    type Attachment,
    type McpBinding,
    type PendingAuthorization,
    type Snapshot,
} from "./attachment.ts";
import type { ContinuationHost, PendingServiceAuthorization, ServiceContinuationHost } from "./continuation.ts";
import { GrantCoordinator, createServiceContinuationHost } from "./oauthHosts.ts";
import {
    assertWorkspaceDefinitionPolicy,
    discoverRegistryCandidates,
    startResidentWorkspaces,
    type Registry,
} from "./moduleHelpers.ts";
import {
    readAdmissionSecrets,
    readSecretsPatch,
    resolveServerSecrets,
    type McpSecretsHost,
} from "./secretsActions.ts";
import { resolveServerCardDefinitionInput } from "./serverCard.ts";
import { BackgroundEventWatchers, type BackgroundEventWatcher } from "./BackgroundEventWatchers.ts";
import { MCP_DEFINITION, SECRETS_MAP_SCHEMA, registerMcpModuleActions } from "./ModuleActions.ts";
import { prepareMcpAttachment, prepareMcpWorkspace, type McpPreparationHost } from "./ModulePreparation.ts";

export interface ModuleOptions {
    readonly env?: NodeJS.ProcessEnv;
}



// {§module-seam-slices} — the slices this module uses.
type SetupSeam = Pick<ModuleSetupSeam,
    "workspacePaths" | "servicePaths" | "operatorEnvironment" | "readServiceEnvironment" | "readWorkspaceEnvironment" | "workspaceStateDirectory" | "serviceStateDirectory" | "registerModuleAction" | "workloadIdentity">
    & Partial<Pick<ModuleSetupSeam, "credentials">>
    & {
        readonly passiveStreams?: Partial<PassiveStreamSink>;
        readonly appendPassiveStream?: PassiveStreamSink["append"];
        readonly closePassiveStream?: PassiveStreamSink["close"];
    }
    & FunctionalitySeam<RuntimeRegistration, RuntimeSchemeFacet>;

export default class Module implements DaemonModule<SetupSeam> {
    readonly #env: NodeJS.ProcessEnv;
    // {§mcp-module} The registry `discover` searches, read at construction; without one the
    // family serves no discovery. An invalid setting withholds discovery alone
    // ({§module-contract}).
    readonly #registry: Registry | null;
    readonly contained: readonly ContainedConfiguration[];
    #serviceEnvironment: SetupSeam["readServiceEnvironment"];
    #workspaceEnvironment!: SetupSeam["readWorkspaceEnvironment"];
    readonly #configurationNotices = new Map<number, readonly Notice[]>();
    #operatorEnvironment!: SetupSeam["operatorEnvironment"];
    #stateDirectory!: SetupSeam["workspaceStateDirectory"];
    #paths!: SetupSeam["workspacePaths"];
    #servicePaths: SetupSeam["servicePaths"];
    #grantStore!: GrantStore;
    #secretStore!: SecretStore;
    // The committed attachments per workspace: the adapter's mirror of the snapshot
    // the coordinator holds, for continuations and refresh.
    readonly #attachments = new Map<number, ReadonlyMap<string, Attachment>>();
    readonly #identities = new Map<number, WorkspaceCapabilityIdentity>();
    readonly #pending = new Map<string, PendingAuthorization>();
    readonly #servicePending = new Map<string, PendingServiceAuthorization>();
    readonly #authorizing = new Set<string>();
    readonly #dirty = new Map<string, symbol>();
    // {§mcp-host-composition} The aliases whose server refused a call for want of a sign-in, by pending key.
    readonly #challenged = new Set<string>();
    // {§oauth-continuation} Each alias's accepted sign-in, by pending key, with the definition it was accepted for; cooling
    // keeps it.
    readonly #grantCoord = new GrantCoordinator(() => this.#grantStore, () => this.#closed);
    readonly #connections = new Set<ServerConnection>();
    readonly #watchdogs = new Map<number, StdioWatchdog>();
    readonly #resourceSchemes = new WeakMap<ServerConnection, McpResources>();
    readonly #refreshTimers = new Map<string, NodeJS.Timeout>();
    readonly #retainWorkspace = new Map<number, () => () => void>();
    readonly #residentLeases = new Map<number, () => void>();
    readonly #operatorDefinitions = new Map<number, ReadonlyMap<string, McpServerDefinition>>();
    readonly #eventWatchers = new BackgroundEventWatchers({
        isClosed: () => this.#closed,
        attachments: this.#attachments,
        passiveStreamSink: () => this.#passiveStreamSink(),
    });
    readonly #openWork = new OpenWorkCoordinator();
    #credentials: ModuleSetupSeam["credentials"] | undefined;
    #workloadIdentity: ModuleSetupSeam["workloadIdentity"];
    #setupPassiveStreams: PassiveStreamSink | undefined;
    #startSeam: StartSeam | undefined;
    #clientRuntimePromise: Promise<typeof ClientRuntimeModule> | null = null;
    #handle: FunctionalityFamilyHandle | undefined;
    #closed = false;
    #stopping: Promise<void> | null = null;

    #watchdogFor(workspaceId: number, rt: typeof ClientRuntimeModule): StdioWatchdog {
        let watchdog = this.#watchdogs.get(workspaceId);
        if (watchdog === undefined) {
            watchdog = new rt.StdioWatchdog();
            this.#watchdogs.set(workspaceId, watchdog);
        }
        return watchdog;
    }

    #loadClientRuntime(): Promise<typeof ClientRuntimeModule> {
        if (this.#clientRuntimePromise === null) {
            const pending = import("./client-runtime.ts").catch((error: unknown) => {
                if (this.#clientRuntimePromise === pending) this.#clientRuntimePromise = null;
                throw error;
            });
            this.#clientRuntimePromise = pending;
        }
        return this.#clientRuntimePromise;
    }

    static init(options: ModuleOptions = {}): Module {
        return new Module(options.env ?? process.env);
    }

    private constructor(environ: NodeJS.ProcessEnv) {
        this.#env = environ;
        let registry: Registry | null = null;
        const contained: ContainedConfiguration[] = [];
        try {
            const { url, limit, auth } = registrySettings(environ);
            if (url !== null) registry = { url, limit, auth };
        } catch (cause) {
            if (!(cause instanceof ConfigurationError)) throw cause;
            contained.push({ key: cause.key, message: cause.message });
        }
        contained.push(...collectConfigurationFailures([
            () => workspaceTransports(environ),
            () => publicOnly(environ),
            () => httpsOnly(environ),
            () => maxResponseBytes(environ),
            () => mcpHosts(environ),
        ]));
        this.#registry = registry;
        this.contained = contained;
    }

    async setup(seam: SetupSeam): Promise<void> {
        this.#credentials = seam.credentials;
        this.#workloadIdentity = seam.workloadIdentity;
        if (typeof seam.passiveStreams?.append === "function") {
            const ps = seam.passiveStreams;
            this.#setupPassiveStreams = {
                append: (a) => ps.append!(a),
                close: typeof ps.close === "function" ? (a) => ps.close!(a) : async () => undefined,
            };
        } else if (typeof seam.appendPassiveStream === "function") {
            this.#setupPassiveStreams = {
                append: (a) => seam.appendPassiveStream!(a),
                close:
                    typeof seam.closePassiveStream === "function"
                        ? (a) => seam.closePassiveStream!(a)
                        : async () => undefined,
            };
        }
        this.#serviceEnvironment = seam.readServiceEnvironment === undefined ? undefined : () => seam.readServiceEnvironment!();
        this.#workspaceEnvironment = (workspaceId) => seam.readWorkspaceEnvironment(workspaceId);
        this.#operatorEnvironment = (source) => seam.operatorEnvironment(source);
        this.#stateDirectory = (workspaceId, owner) => seam.workspaceStateDirectory(workspaceId, owner);
        this.#paths = (workspaceId) => seam.workspacePaths(workspaceId);
        this.#servicePaths = seam.servicePaths === undefined ? undefined : () => seam.servicePaths!();
        this.#grantStore = new GrantStore({
            stateDirectory: (workspaceId, owner) => seam.workspaceStateDirectory(workspaceId, owner),
            ...(seam.serviceStateDirectory === undefined
                ? {}
                : { serviceStateDirectory: (owner) => seam.serviceStateDirectory!(owner) }),
        });
        this.#secretStore = new SecretStore({
            stateDirectory: (workspaceId, owner) => seam.workspaceStateDirectory(workspaceId, owner),
            ...(seam.serviceStateDirectory === undefined
                ? {}
                : { serviceStateDirectory: (owner) => seam.serviceStateDirectory!(owner) }),
        });
        const registry = this.#registry === null
            ? null
            : {
                  ...this.#registry,
                  operatorEnvironment: () => this.#operatorEnvironment(this.#env),
                  getWorkloadIdentity: () => this.#workloadIdentity?.face() ?? null,
              };
        this.#handle = seam.registerFunctionalityAdapter<McpServerDefinition, Snapshot>({
            family: FAMILY,
            namespaceOwner: OWNER,
            scopes: ["service", "workspace"],
            selectionScopes: ["session"],
            summary: "List or manage MCP servers.",
            aliasPattern: SERVER_NAME,
            definitionSchema: MCP_DEFINITION,
            actionAddProperties: { secrets: SECRETS_MAP_SCHEMA },
            example: { alias: "example-server", type: "stdio", command: "npx", args: ["-y", "example-mcp-server@1.0.0"] },
            docsDir: fileURLToPath(new URL("..", import.meta.url)),
            scheme: new McpFamilyResources(() => this.#handleOrThrow()),
            ...(registry === null ? {} : {
                discovery: {
                    inputs: ["query"],
                    emptyListsAll: true,
                    details: "`{\"discover\": true}` browses the MCP Registry; `{\"discover\": \"<query>\"}` searches by server name (`cursor` and `limit` paginate results) or resolves hosted SEP-2127 MCP Server Cards from a domain, AI Catalog URL, or Server Card URL. Each candidate carries the exact definition to add.",
                },
                discover: (query) => discoverRegistryCandidates(this.#env, query, registry),
            }),
            available: (identity) => this.#available(identity),
            configurationNotices: ({ workspaceId }) => this.#configurationNotices.get(workspaceId) ?? [],
            admit: (input, identity, caller) => this.#admit(input, identity, caller),
            assertOperationAllowed: (verb, alias, current, identity) =>
                this.#assertOperationAllowed(verb, alias, current, identity),
            prepare: (preparation) => this.#prepare(preparation),
            commitService: (admissions) => this.#commitService(admissions),
            teardown: (snapshot, identity) => this.#teardown(snapshot, identity),
            forget: (source, identity) => this.#forget(source, identity),
            refreshIfChanged: (identity) => this.#refreshIfChanged(identity),
            policy: () => {
                try {
                    return mcpPolicy(this.#env);
                } catch {
                    return { workspaceTransports: [], publicOnly: true, httpsOnly: true, hosts: [] };
                }
            },
        });
        // Protocol continuations beneath the common grammar.
        const continuation = this.#continuationHost();
        const serviceContinuation = this.#serviceContinuationHost();
        const secretsHost = this.#secretsHost();
        registerMcpModuleActions(seam.registerModuleAction.bind(seam), {
            env: this.#env,
            continuation,
            serviceContinuation,
            secretsHost,
            loadClientRuntime: () => this.#loadClientRuntime(),
            resolveWorkspaceOAuthSubject: (context) => this.#resolveWorkspaceOAuthSubject(context),
            withServerConnection: (wsId, srv, fn) => this.#withServerConnection(wsId, srv, fn),
            workspacePaths: (wsId) => this.#paths(wsId),
            handleOrThrow: () => this.#handleOrThrow(),
            watchEvents: (wsId, params) => this.#eventWatchers.watch(wsId, isRecord(params) ? params : {}),
        });
    }

    async start(seam: StartSeam): Promise<void> {
        this.#startSeam = seam;
        this.#openWork.attachSeam(seam);
        await startResidentWorkspaces({
            env: this.#env,
            seam,
            openWork: this.#openWork,
            workspacePaths: (workspaceId) => this.#paths(workspaceId),
            ...(this.#servicePaths === undefined ? {} : { servicePaths: this.#servicePaths }),
        });
    }

    async #available(identity: FunctionalityIdentity): ReturnType<typeof configuredDefinitions> {
        if (identity.scope === "service") {
            const paths = this.#servicePaths === undefined
                ? { configurationRoots: [] }
                : this.#servicePaths();
            return await configuredDefinitions(
                paths.configurationRoots.map(({ directory }) => directory),
                this.#env,
                () => {},
            );
        }
        const { workspaceId } = identity;
        const notices: Notice[] = [];
        this.#configurationNotices.set(workspaceId, notices);
        const { configurationRoots, workspaceName, projectRoot } = await this.#paths(workspaceId);
        const portableProjectFiles = new Set<string>();
        const discoverySources = configurationRoots.flatMap(({ scope, directory }) => {
            if (scope !== "project") return [directory];
            const portable = join(projectRoot ?? dirname(directory), ".mcp.json");
            portableProjectFiles.add(portable);
            return [directory, portable];
        });
        const definitions = await configuredDefinitions(
            discoverySources,
            this.#env,
            (notice) => notices.push(notice),
        );
        const projectRoots = configurationRoots.filter(({ scope }) => scope === "project");
        const projectFiles = new Set([
            ...projectRoots.map(({ directory }) => join(directory, "mcp.json")),
            ...portableProjectFiles,
        ]);
        const projectDropInPrefixes = projectRoots.map(({ directory }) => `${join(directory, "mcp.d")}${sep}`);
        const isProjectSource = (source: string): boolean =>
            projectFiles.has(source) || projectDropInPrefixes.some((prefix) => source.startsWith(prefix));
        const operatorDefinitions = new Map(
            definitions
                .filter((entry) => entry.provenance === undefined || !isProjectSource(entry.provenance.source))
                .map((entry) => [entry.alias, entry.definition] as const),
        );
        this.#operatorDefinitions.set(workspaceId, operatorDefinitions);
        return definitions.map((entry) => {
            if (operatorDefinitions.has(entry.alias) && !matchesWorkspaceBinding(entry.alias, entry.definition, this.#env, workspaceName)) {
                return { ...entry, enabled: false, posture: "disabled" as const };
            }
            return entry;
        });
    }

    // {§functionality-inspection} — a server's definition is complete, so the coordinator's
    // comparison of what it would prepare with what it published is the change test.
    async #refreshIfChanged(identity: WorkspaceCapabilityIdentity): Promise<void> {
        await this.#handleOrThrow().refresh(identity, { gate: "none", ifChanged: true });
    }

    #isOperatorDefinition(workspaceId: number, alias: string, definition: McpServerDefinition): boolean {
        const operatorDef = this.#operatorDefinitions.get(workspaceId)?.get(alias);
        return operatorDef !== undefined && isDeepStrictEqual(operatorDef, definition);
    }

    // {§mcp-secrets} {§functionality-adapter} Guard workspace MCP servers holding client secrets against model mutation.
    async #assertOperationAllowed(
        verb: "add" | "replace" | "enable" | "disable" | "remove",
        alias: string,
        _current: { readonly origin: FunctionalityOrigin; readonly definition: McpServerDefinition; readonly enabled: boolean } | undefined,
        identity: FunctionalityIdentity,
    ): Promise<void> {
        if (identity.scope !== "service" && await this.#secretStore.has(identity.workspaceId, alias).catch(() => false)) {
            throw actionError(
                "mcp-client-protected",
                403,
                `MCP server '${alias}' has client-configured workspace secrets; model '${verb}' was refused.`,
                { server: alias, retryable: false },
            );
        }
    }

    #secretsHost(): McpSecretsHost {
        return {
            assertOpen: () => this.#assertOpen(),
            secretStore: () => this.#secretStore,
            invokeList: (identity) => this.#handleOrThrow().invoke("list", {}, identity),
            ensureOperatorDefinitions: async (workspaceId) => {
                await this.#available({ workspaceId, scope: "workspace" });
            },
            hasOperatorDefinitions: (workspaceId) => this.#operatorDefinitions.has(workspaceId),
            isOperatorDefinition: (workspaceId, alias, definition) =>
                this.#isOperatorDefinition(workspaceId, alias, definition),
            refreshServiceAfterSecretChange: (alias) => this.#refreshServiceAfterSecretChange(alias),
            refreshWorkspaceAfterSecretChange: (workspaceId, alias) =>
                this.#refreshWorkspaceAfterSecretChange(workspaceId, alias),
        };
    }

    async #refreshServiceAfterSecretChange(alias: string): Promise<void> {
        for (const [workspaceId, snapshot] of this.#attachments) {
            const current = snapshot.get(alias);
            if (current === undefined || current.origin === "workspace") continue;
            this.#dirty.set(this.#pendingKey(workspaceId, alias), Symbol());
        }
        await this.#handleOrThrow().refreshAll?.({ gate: "try" });
    }

    async #refreshWorkspaceAfterSecretChange(workspaceId: number, alias: string): Promise<void> {
        try {
            await this.#handleOrThrow().refresh({ workspaceId }, { gate: "try" });
        } catch (cause) {
            if (statusOf(cause) === 409) {
                const key = this.#pendingKey(workspaceId, alias);
                this.#dirty.set(key, Symbol());
                this.#scheduleCatalogRefresh(workspaceId, alias);
                return;
            }
            throw cause;
        }
    }

    async #commitService(admissions: readonly FunctionalityAdmission<McpServerDefinition>[]): Promise<void> {
        for (const admission of admissions) {
            const patch = readAdmissionSecrets(admission.preparation);
            if (patch === undefined) continue;
            await this.#secretStore.set("service", admission.alias, patch, null);
            for (const [workspaceId, snapshot] of this.#attachments) {
                const current = snapshot.get(admission.alias);
                if (current === undefined || current.origin === "workspace") continue;
                this.#dirty.set(this.#pendingKey(workspaceId, admission.alias), Symbol());
            }
        }
    }

    // {§mcp-secrets} Resolve per-server secrets with workspace > service (non-workspace operator/service only) precedence.
    async #secretsFor(
        workspaceId: number,
        binding: McpBinding,
        stagedWorkspaceSecrets?: Readonly<Record<string, string>>,
    ): Promise<Readonly<Record<string, string>>> {
        return resolveServerSecrets(this.#secretsHost(), workspaceId, binding, stagedWorkspaceSecrets);
    }

    // {§mcp-server-definition} {§mcp-secrets} Live additions use the same schema as configured definitions;
    // client-originated `add`/`replace` may attach `secrets` staged into initial preparation before commit.
    async #admit(
        input: unknown,
        identity?: FunctionalityIdentity,
        caller?: FunctionalityCaller,
    ): Promise<FunctionalityAdmission<McpServerDefinition>> {
        const params = objectOf(input) ?? {};
        if (typeof params.alias !== "string" || params.alias.length === 0) {
            throw actionError("alias-required", 400, "MCP server definition needs an alias.", { retryable: false });
        }
        const { alias, scope: _scope, secrets: rawSecrets, ...rawDefinition } = params;
        if (rawSecrets !== undefined && caller === "operation") {
            throw actionError(
                "mcp-client-protected",
                403,
                `MCP server '${alias}' secrets are client-only; model addition with 'secrets' was refused.`,
                { server: alias, retryable: false },
            );
        }
        const secretsPatch = rawSecrets === undefined ? undefined : readSecretsPatch({ secrets: rawSecrets });
        const resolvedRawDefinition = await resolveServerCardDefinitionInput(this.#env, alias, rawDefinition);
        let definition: McpServerDefinition;
        try {
            definition = readDefinition(resolvedRawDefinition, alias);
        } catch (cause) {
            const diag = cause instanceof Error ? cause.message.trim() : String(cause).trim();
            throw actionError("definition-invalid", 400, "The MCP server definition is invalid.", {
                ...(diag.length > 0 && diag !== "The MCP server definition is invalid." ? { diagnostic: diag } : {}),
                retryable: false,
            }, cause);
        }
        await assertWorkspaceDefinitionPolicy(this.#env, alias, definition);
        if (identity !== undefined && identity.scope !== "service" && definition.plurnkWorkspace !== undefined) {
            const [{ workspaceName }, environment] = await Promise.all([
                this.#paths(identity.workspaceId),
                this.#workspaceEnvironment(identity.workspaceId),
            ]);
            assertWorkspaceDefinitionScope(alias, definition, workspaceName, environment(this.#operatorEnvironment(this.#env)));
        }
        return secretsPatch === undefined
            ? { alias, definition }
            : { alias, definition, preparation: { secrets: secretsPatch } };
    }

    #assertOpen(): void {
        if (this.#closed) throw new Error("MCP module is closed.");
    }

    #handleOrThrow(): FunctionalityFamilyHandle {
        if (this.#handle === undefined) throw new Error("MCP module is not set up.");
        return this.#handle;
    }

    #isAuthActive(): boolean {
        const face = (this.#credentials ?? this.#startSeam?.credentials)?.face();
        return face !== undefined && face !== null;
    }

    #resolveWorkspaceOAuthSubject(context: { readonly subject?: string }): string | undefined {
        if (!this.#isAuthActive()) return undefined;
        const subject = typeof context.subject === "string" ? context.subject.trim() : "";
        if (subject.length === 0) {
            throw actionError(
                "bearer-token-required",
                401,
                "An authenticated principal is required for workspace MCP OAuth when daemon authentication is active.",
                { retryable: false },
            );
        }
        return subject;
    }

    #pendingKey(workspaceId: number, name: string, subject?: string): string {
        return subject === undefined ? `${workspaceId}:${name}` : `${workspaceId}:${name}\0${subject}`;
    }

    #retain(workspaceId: number): () => void {
        const retain = this.#retainWorkspace.get(workspaceId);
        if (retain === undefined) {
            throw new Error(`MCP workspace ${workspaceId} has no Functionality residency context.`);
        }
        return retain();
    }

    #passiveStreamSink(): PassiveStreamSink | undefined {
        if (
            typeof this.#startSeam?.appendPassiveStream === "function"
            && typeof this.#startSeam?.closePassiveStream === "function"
        ) {
            return {
                append: (a) => this.#startSeam!.appendPassiveStream!(a),
                close: (a) => this.#startSeam!.closePassiveStream!(a),
            };
        }
        return this.#setupPassiveStreams;
    }

    #abortBackgroundWatchers(predicate: (watcher: BackgroundEventWatcher) => boolean): void {
        this.#eventWatchers.abortMatching(predicate);
    }

    async #closeOwned(connections: readonly ServerConnection[]): Promise<void> {
        const owned = [...new Set(connections)];
        if (owned.length > 0) {
            const ownedSet = new Set(owned);
            this.#abortBackgroundWatchers((w) => ownedSet.has(w.connection));
        }
        await Promise.allSettled(
            owned.map((connection) => this.#resourceSchemes.get(connection)?.closePassiveStreams() ?? Promise.resolve()),
        );
        const results = await Promise.allSettled(
            owned.map((connection) => connection.close()),
        );
        const errors: unknown[] = [];
        for (const [index, result] of results.entries()) {
            if (result.status === "fulfilled") {
                this.#connections.delete(owned[index]);
                continue;
            }
            errors.push(...errorsOf(result.reason));
        }
        if (errors.length > 0) throw new AggregateError(errors, "MCP connection shutdown failed");
    }

    #preparationHost(): McpPreparationHost {
        return {
            env: this.#env,
            isClosed: () => this.#closed,
            assertOpen: () => this.#assertOpen(),
            loadClientRuntime: () => this.#loadClientRuntime(),
            workspaceEnvironment: (wsId) => this.#workspaceEnvironment(wsId),
            operatorEnvironment: (src) => this.#operatorEnvironment(src),
            stateDirectory: (wsId, owner) => this.#stateDirectory(wsId, owner),
            workspacePaths: (wsId) => this.#paths(wsId),
            isOperatorDefinition: (wsId, alias, def) => this.#isOperatorDefinition(wsId, alias, def),
            secretsFor: (wsId, binding, staged) => this.#secretsFor(wsId, binding, staged),
            isAuthActive: () => this.#isAuthActive(),
            grantCoord: this.#grantCoord,
            startSeam: () => this.#startSeam,
            watchdogFor: (wsId, rt) => this.#watchdogFor(wsId, rt),
            workloadIdentity: () => this.#workloadIdentity,
            openWork: this.#openWork,
            resourceSchemes: this.#resourceSchemes,
            connections: this.#connections,
            pendingKey: (wsId, name, sub) => this.#pendingKey(wsId, name, sub),
            dirty: this.#dirty,
            challenged: this.#challenged,
            scheduleCatalogRefresh: (wsId, name, attempt) => this.#scheduleCatalogRefresh(wsId, name, attempt),
            clearCatalogRefresh: (key) => this.#clearCatalogRefresh(key),
            retain: (wsId) => this.#retain(wsId),
            passiveStreamSink: () => this.#passiveStreamSink(),
            closeOwned: (conns) => this.#closeOwned(conns),
            identities: this.#identities,
            retainWorkspace: this.#retainWorkspace,
            attachments: this.#attachments,
            pending: this.#pending,
            residentLeases: this.#residentLeases,
            secretStore: this.#secretStore,
            abortBackgroundWatchers: (pred) => this.#abortBackgroundWatchers(pred),
        };
    }

    #prepareAttachment(
        workspaceId: number,
        binding: McpBinding,
        connection?: ServerConnection,
        oauthRedirectUrl?: string,
        signal?: AbortSignal,
        stagedWorkspaceSecrets?: Readonly<Record<string, string>>,
        oauthSubject?: string,
    ): Promise<Attachment> {
        return prepareMcpAttachment(
            this.#preparationHost(),
            workspaceId,
            binding,
            connection,
            oauthRedirectUrl,
            signal,
            stagedWorkspaceSecrets,
            oauthSubject,
        );
    }

    #prepare(
        preparation: FunctionalityPreparation<McpServerDefinition, Snapshot>,
    ): Promise<FunctionalityPrepared<RuntimeRegistration, Snapshot>> {
        return prepareMcpWorkspace(this.#preparationHost(), preparation);
    }

    async #teardown(snapshot: Snapshot, identity: WorkspaceCapabilityIdentity): Promise<void> {
        const { workspaceId } = identity;
        const pending = [...this.#pending.keys()].filter((key) => key.startsWith(`${workspaceId}:`));
        if (pending.length > 0) {
            throw new Error(`MCP workspace ${workspaceId} cannot cool with pending OAuth residency.`);
        }
        for (const key of this.#dirty.keys()) {
            if (key.startsWith(`${workspaceId}:`)) this.#clearCatalogRefresh(key);
        }
        for (const key of [...this.#challenged]) if (key.startsWith(`${workspaceId}:`)) this.#challenged.delete(key);
        this.#abortBackgroundWatchers((w) => w.workspaceId === workspaceId);
        const connections = [...snapshot.values()].flatMap((attachment) => attachmentConnection(attachment) ?? []);
        const residentRelease = this.#residentLeases.get(workspaceId);
        if (residentRelease !== undefined) {
            this.#residentLeases.delete(workspaceId);
            residentRelease();
        }
        this.#attachments.delete(workspaceId);
        this.#configurationNotices.delete(workspaceId);
        this.#retainWorkspace.delete(workspaceId);
        this.#identities.delete(workspaceId);
        this.#operatorDefinitions.delete(workspaceId);
        await this.#closeOwned(connections);
        const watchdog = this.#watchdogs.get(workspaceId);
        if (watchdog !== undefined) {
            this.#watchdogs.delete(workspaceId);
            await watchdog.close();
        }
    }

    #continuationHost(): ContinuationHost {
        return {
            isClosed: () => this.#closed,
            attachments: this.#attachments,
            pending: this.#pending,
            authorizing: this.#authorizing,
            challenged: this.#challenged,
            dirty: this.#dirty,
            grants: this.#grantCoord.grants,
            recordGrant: (workspaceId, entry, subject) => this.#grantCoord.record(workspaceId, entry, subject),
            hasSubjectGrant: async (workspaceId, binding, subject) =>
                (await this.#grantCoord.loadFromScope(workspaceId, binding, subject)) !== undefined,
            hasSharedServiceGrant: async (binding) => {
                if (binding.origin === "workspace") return false;
                try {
                    return (await this.#grantCoord.loadFromScope("service", binding)) !== undefined;
                } catch {
                    return false;
                }
            },
            pendingKey: (workspaceId, name, subject) => this.#pendingKey(workspaceId, name, subject),
            retain: (workspaceId) => this.#retain(workspaceId),
            closeOwned: (connections) => this.#closeOwned(connections),
            prepareAttachment: (workspaceId, binding, connection, oauthRedirectUrl, signal, stagedSecrets, oauthSubject) =>
                this.#prepareAttachment(workspaceId, binding, connection, oauthRedirectUrl, signal, stagedSecrets, oauthSubject),
            refreshCatalog: (workspaceId, name, attempt) => this.#refreshCatalog(workspaceId, name, attempt),
        };
    }

    #serviceContinuationHost(): ServiceContinuationHost {
        return createServiceContinuationHost({
            env: this.#env,
            isClosed: () => this.#closed,
            assertOpen: () => this.#assertOpen(),
            servicePending: this.#servicePending,
            authorizing: this.#authorizing,
            handleOrThrow: () => this.#handleOrThrow(),
            loadClientRuntime: () => this.#loadClientRuntime(),
            readServiceEnvironment: () => this.#serviceEnvironment,
            secretStore: () => this.#secretStore,
            operatorEnvironment: (source) => this.#operatorEnvironment(source),
            connections: this.#connections,
            recordServiceGrant: (entry) => this.#grantCoord.record("service", entry),
            attachments: this.#attachments,
            challenged: this.#challenged,
            dirty: this.#dirty,
            pendingKey: (workspaceId, name) => this.#pendingKey(workspaceId, name),
            closeOwned: (connections) => this.#closeOwned(connections),
        });
    }

    async #withServerConnection<T>(
        workspaceId: number,
        server: string,
        fn: (connection: ServerConnection) => Promise<T>,
    ): Promise<T> {
        this.#assertOpen();
        const snapshot = this.#attachments.get(workspaceId);
        if (snapshot !== undefined) {
            const attachment = snapshot.get(server);
            if (attachment === undefined) {
                throw actionError(
                    "server-not-connected",
                    404,
                    `MCP server '${server}' is not connected in workspace ${workspaceId}.`,
                    { server, retryable: false },
                );
            }
            if (attachment.kind === "authorization-required") {
                throw actionError(
                    "authorization-required",
                    401,
                    `MCP server '${server}' requires operator authorization.`,
                    { server, retryable: false },
                );
            }
            if (attachment.kind === "unavailable") {
                throw new ModuleActionError(attachment.problem);
            }
            return await fn(attachment.connection);
        }
        const definitions = await this.#available({ workspaceId });
        const entry = definitions.find((item) => item.alias === server && item.enabled);
        if (entry === undefined) {
            throw actionError(
                "server-not-connected",
                404,
                `MCP server '${server}' is not connected in workspace ${workspaceId}.`,
                { server, retryable: false },
            );
        }
        const attachment = await this.#prepareAttachment(workspaceId, bindingOf(server, entry));
        try {
            if (attachment.kind === "authorization-required") {
                throw actionError(
                    "authorization-required",
                    401,
                    `MCP server '${server}' requires operator authorization.`,
                    { server, retryable: false },
                );
            }
            if (attachment.kind === "unavailable") {
                throw new ModuleActionError(attachment.problem);
            }
            return await fn(attachment.connection);
        } finally {
            const conn = attachmentConnection(attachment);
            if (conn !== undefined) await this.#closeOwned([conn]);
        }
    }

    async #forget(
        source: FunctionalityDefinitionSource<McpServerDefinition>,
        identity: FunctionalityIdentity,
    ): Promise<void> {
        if (identity.scope === "service") {
            let activeRequests = 0;
            for (const snapshot of this.#attachments.values()) {
                const attachment = snapshot.get(source.alias);
                if (attachment !== undefined && attachment.origin === "service") {
                    activeRequests += attachmentConnection(attachment)?.activeRequests ?? 0;
                }
            }
            if (activeRequests > 0) {
                throw actionError(
                    "server-busy",
                    409,
                    `MCP server '${source.alias}' has ${activeRequests} active request(s).`,
                    { server: source.alias, activeRequests, retryable: true },
                );
            }
            const pending = this.#servicePending.get(source.alias);
            if (pending !== undefined) {
                this.#servicePending.delete(source.alias);
                await this.#closeOwned([pending.connection]);
            }
            this.#grantCoord.deleteCached("service", source.alias);
            await Promise.all([
                this.#grantStore.delete("service", source.alias),
                this.#secretStore.delete("service", source.alias),
            ]);
            return;
        }
        const attachment = this.#attachments.get(identity.workspaceId)?.get(source.alias);
        const activeRequests = attachment === undefined ? 0 : (attachmentConnection(attachment)?.activeRequests ?? 0);
        if (activeRequests > 0) {
            throw actionError(
                "server-busy",
                409,
                `MCP server '${source.alias}' has ${activeRequests} active request(s).`,
                { server: source.alias, activeRequests, retryable: true },
            );
        }
        this.#grantCoord.deleteCached(identity.workspaceId, source.alias);
        await Promise.all([
            this.#grantStore.deleteAllForAlias(identity.workspaceId, source.alias),
            this.#secretStore.delete(identity.workspaceId, source.alias),
        ]);
    }

    // A live catalog change republishes the unchanged state; the dirty alias
    // rebuilds its executor on the next preparation.
    #scheduleCatalogRefresh(workspaceId: number, name: string, attempt = 0): void {
        if (this.#closed) return;
        const key = this.#pendingKey(workspaceId, name);
        if (!this.#dirty.has(key) || this.#refreshTimers.has(key)) return;
        const delay = retryDelayMs(retryPacing(this.#env), attempt);
        const timer = setTimeout(() => {
            this.#refreshTimers.delete(key);
            this.#refreshCatalog(workspaceId, name, attempt);
        }, delay);
        timer.unref();
        this.#refreshTimers.set(key, timer);
    }

    #refreshCatalog(workspaceId: number, name: string, attempt = 0): void {
        const key = this.#pendingKey(workspaceId, name);
        const identity = this.#identities.get(workspaceId);
        if (identity === undefined || this.#closed) {
            this.#dirty.delete(key);
            return;
        }
        void this.#handleOrThrow().refresh(identity).then(() => {
            if (this.#dirty.has(key)) this.#scheduleCatalogRefresh(workspaceId, name, attempt + 1);
        }).catch((error: unknown) => {
            if (statusOf(error) === 409) {
                this.#scheduleCatalogRefresh(workspaceId, name, attempt + 1);
                return;
            }
            console.error(`MCP server '${name}' capability refresh failed:`, error);
        });
    }

    #clearCatalogRefresh(key: string): void {
        this.#dirty.delete(key);
        clearTimeout(this.#refreshTimers.get(key));
        this.#refreshTimers.delete(key);
    }

    // {§mcp-module} — active outbound/inbound MCP operations, resident Open Work servers, and pending PKCE sign-ins.
    quiescence(): ModuleQuiescence {
        const blockers: string[] = [];
        const hasActiveRequests =
            [...this.#connections].some((connection) => connection.activeRequests > 0)
            || this.#openWork.activeSamples > 0
            || this.#refreshTimers.size > 0;
        if (hasActiveRequests) {
            blockers.push("mcp:active");
        }
        if (this.#residentLeases.size > 0) {
            blockers.push("mcp:resident");
        }
        if (this.#pending.size > 0 || this.#servicePending.size > 0 || this.#authorizing.size > 0) {
            blockers.push("oauth:pending");
        }
        return { blockers };
    }

    stop(): Promise<void> {
        this.#stopping ??= this.#stop();
        return this.#stopping;
    }

    close(): Promise<void> {
        return this.stop();
    }

    async #stop(): Promise<void> {
        this.#closed = true;
        this.#eventWatchers.clear();
        this.#openWork.close();
        for (const timer of this.#refreshTimers.values()) clearTimeout(timer);
        this.#refreshTimers.clear();
        this.#dirty.clear();
        this.#challenged.clear();
        this.#grantCoord.clear();
        const closing = this.#closeOwned([...this.#connections]);
        const watchdogs = [...this.#watchdogs.values()];
        this.#watchdogs.clear();
        this.#attachments.clear();
        this.#configurationNotices.clear();
        for (const release of this.#residentLeases.values()) release();
        this.#residentLeases.clear();
        for (const pending of this.#pending.values()) pending.releaseWorkspace();
        this.#pending.clear();
        this.#servicePending.clear();
        this.#retainWorkspace.clear();
        this.#identities.clear();
        this.#operatorDefinitions.clear();
        await Promise.all([
            closing.finally(() => Promise.all(watchdogs.map((watchdog) => watchdog.close()))),
            this.#grantStore?.flush(),
            this.#secretStore?.flush(),
        ]);
    }
}
