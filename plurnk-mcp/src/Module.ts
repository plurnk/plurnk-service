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
    type FunctionalityOutcome,
    type FunctionalityPreparation,
    type FunctionalityPrepared,
    type McpServerDefinition,
    type JsonSchema,
    type WorkspaceCapabilityIdentity,
} from "@plurnk/plurnk-contracts";
import type { RuntimeRegistration } from "@plurnk/plurnk-execs";
import type { RuntimeSchemeFacet } from "@plurnk/plurnk-schemes";
import type { ContainedConfiguration, DaemonModule, FunctionalitySeam, ModuleQuiescence, ModuleSetupSeam } from "@plurnk/plurnk-modules";
import { ConfigurationError, collectConfigurationFailures } from "@plurnk/plurnk-meta";

import type ServerConnection from "./client.ts";
import type { ServerConnectionOptions } from "./client.ts";
import type * as ClientRuntimeModule from "./client-runtime.ts";
import type { StdioWatchdog } from "./stdioWatchdog.ts";
import {
    SERVER_NAME,
    configuredDefinitions,
    connectTimeoutMs,
    httpsOnly,
    maxResponseBytes,
    mcpHosts,
    mcpPolicy,
    publicOnly,
    retryDelayMs,
    retryPacing,
    registrySettings,
    serverSettings,
    tracePropagation,
    workspaceTransports,
    type ToolPolicy,
} from "./config.ts";
import {
    OpenWorkCoordinator,
    assertWorkspaceDefinitionScope,
    matchesWorkspaceBinding,
    resolveServerBinding,
    withSyntheticEnv,
    type ServerBinding,
    type StartSeam,
} from "./openWork.ts";
import McpFamilyResources from "./McpFamilyResources.ts";
import type McpResources from "./McpResources.ts";
import type { PassiveStreamSink } from "./McpResources.ts";
import GrantStore from "./grantStore.ts";
import SecretStore, { computeSecretDigest } from "./secretStore.ts";
import {
    FAMILY,
    OWNER,
    ModuleActionError,
    actionError,
    activeDetail,
    assertActionKeys,
    attachmentConnection,
    bindingOf,
    errorsOf,
    isDeterministicMcpFailure,
    objectOf,
    requiredString,
    sameBinding,
    statusOf,
    workspaceIdentityOf,
    type Attachment,
    type ConnectedAttachment,
    type McpBinding,
    type PendingAuthorization,
    type Snapshot,
} from "./attachment.ts";
import type { ContinuationHost, PendingServiceAuthorization, ServiceContinuationHost } from "./continuation.ts";
import { GrantCoordinator, createServiceContinuationHost } from "./oauthHosts.ts";
import {
    assertWorkspaceDefinitionPolicy,
    canonicalQueryJson,
    discoverRegistryCandidates,
    executeDeclaredSkillsAction,
    executeSkillsAction,
    startResidentWorkspaces,
    type Registry,
} from "./moduleHelpers.ts";
import {
    readAdmissionSecrets,
    readSecretsPatch,
    resolveServerSecrets,
    serviceSecretsList,
    serviceSecretsSet,
    serviceSecretsUnset,
    workspaceSecretsList,
    workspaceSecretsSet,
    workspaceSecretsUnset,
    type McpSecretsHost,
} from "./secretsActions.ts";
import { resolveServerCardDefinitionInput } from "./serverCard.ts";

const NONEMPTY_STRING = { type: "string", minLength: 1 } as const;
const OPEN_OBJECT = { type: "object", additionalProperties: true } as const;
const MCP_DEFINITION = { $ref: "https://schemas.plurnk.xyz/v0/McpServerDefinition.json" } as const;
const actionInput = (
    properties: Readonly<Record<string, JsonSchema>>,
    required: readonly string[] = [],
): JsonSchema => ({
    type: "object",
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required: [...required] }),
});

export interface ModuleOptions {
    readonly env?: NodeJS.ProcessEnv;
}

interface BackgroundEventWatcher {
    readonly key: string;
    readonly workspaceId: number;
    readonly server: string;
    readonly event: string;
    readonly queryKey: string;
    readonly target: string;
    readonly connection: ServerConnection;
    readonly abort: AbortController;
}

const DECLARED_SKILLS_OUTPUT: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: ["skills"],
    properties: {
        skills: {
            type: "array",
            items: {
                type: "object",
                additionalProperties: false,
                required: ["alias", "server", "source", "origin", "provenance"],
                properties: {
                    alias: NONEMPTY_STRING,
                    server: NONEMPTY_STRING,
                    source: NONEMPTY_STRING,
                    sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
                    origin: { type: "string", enum: ["host", "service", "workspace", "session"] },
                    provenance: {
                        type: "object",
                        additionalProperties: false,
                        required: ["kind", "source"],
                        properties: {
                            kind: NONEMPTY_STRING,
                            source: NONEMPTY_STRING,
                            reference: NONEMPTY_STRING,
                        },
                    },
                },
            },
        },
    },
};

const EVENTS_WATCH_OUTPUT: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: ["watching", "target"],
    properties: {
        watching: { type: "boolean" },
        target: NONEMPTY_STRING,
    },
};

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
    readonly #backgroundEventWatchers = new Map<string, BackgroundEventWatcher>();
    readonly #passiveAppendQueues = new Map<string, Promise<void>>();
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
        const secretsMapSchema: JsonSchema = {
            type: "object",
            minProperties: 1,
            additionalProperties: { type: "string" },
        };
        const secretKeysArraySchema: JsonSchema = {
            type: "array",
            items: NONEMPTY_STRING,
        };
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
            actionAddProperties: { secrets: secretsMapSchema },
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
        seam.registerModuleAction({
            name: "service.mcp.oauth.begin",
            scope: "daemon",
            residency: "none",
            inputSchema: actionInput({ alias: NONEMPTY_STRING, redirectUrl: NONEMPTY_STRING }, ["alias", "redirectUrl"]),
            outputSchema: { $ref: "https://schemas.plurnk.xyz/v0/McpOAuthBeginResult.json" },
            handler: async (params, context) => {
                if (context.scope !== "daemon") throw new Error("service.mcp.oauth.begin requires a daemon-scoped context.");
                return (await this.#loadClientRuntime()).beginServiceOAuth(serviceContinuation, params);
            },
        });
        seam.registerModuleAction({
            name: "service.mcp.oauth.complete",
            scope: "daemon",
            residency: "none",
            inputSchema: actionInput({ alias: NONEMPTY_STRING, callbackUrl: NONEMPTY_STRING }, ["alias", "callbackUrl"]),
            outputSchema: { $ref: "https://schemas.plurnk.xyz/v0/McpOAuthCompletionResult.json" },
            handler: async (params, context) => {
                if (context.scope !== "daemon") throw new Error("service.mcp.oauth.complete requires a daemon-scoped context.");
                return (await this.#loadClientRuntime()).completeServiceOAuth(serviceContinuation, params);
            },
        });
        seam.registerModuleAction({
            name: "workspace.mcp.oauth.begin",
            scope: "workspace",
            residency: "required",
            inputSchema: actionInput({ alias: NONEMPTY_STRING, redirectUrl: NONEMPTY_STRING }, ["alias", "redirectUrl"]),
            outputSchema: { $ref: "https://schemas.plurnk.xyz/v0/McpOAuthBeginResult.json" },
            handler: async (params, context) =>
                (await this.#loadClientRuntime()).beginOAuth(
                    continuation,
                    workspaceIdentityOf(context),
                    params,
                    this.#resolveWorkspaceOAuthSubject(context),
                ),
        });
        seam.registerModuleAction({
            name: "workspace.mcp.oauth.complete",
            scope: "workspace",
            residency: "required",
            inputSchema: actionInput({ alias: NONEMPTY_STRING, callbackUrl: NONEMPTY_STRING }, ["alias", "callbackUrl"]),
            outputSchema: { $ref: "https://schemas.plurnk.xyz/v0/McpOAuthCompletionResult.json" },
            handler: async (params, context) =>
                (await this.#loadClientRuntime()).completeOAuth(
                    continuation,
                    workspaceIdentityOf(context),
                    params,
                    this.#resolveWorkspaceOAuthSubject(context),
                ),
        });
        seam.registerModuleAction({
            name: "workspace.mcp.complete",
            scope: "workspace",
            residency: "required",
            inputSchema: actionInput({
                server: NONEMPTY_STRING,
                ref: OPEN_OBJECT,
                argument: OPEN_OBJECT,
                context: OPEN_OBJECT,
            }, ["server", "ref", "argument"]),
            outputSchema: OPEN_OBJECT,
            handler: async (params, context) => (await this.#loadClientRuntime()).completePromptOrResource(continuation, workspaceIdentityOf(context).workspaceId, params),
        });
        const secretsHost = this.#secretsHost();
        seam.registerModuleAction({
            name: "workspace.mcp.skills",
            scope: "workspace",
            residency: "none",
            inputSchema: actionInput({
                server: NONEMPTY_STRING,
                skill: NONEMPTY_STRING,
                includeFiles: { type: "boolean" },
                includeManifest: { type: "boolean" },
                readPath: NONEMPTY_STRING,
                verify: { type: "boolean" },
            }, ["server"]),
            outputSchema: OPEN_OBJECT,
            handler: (params, context) => executeSkillsAction({
                workspaceId: workspaceIdentityOf(context).workspaceId,
                params,
                withServerConnection: (wsId, srv, fn) => this.#withServerConnection(wsId, srv, fn),
                loadClientRuntime: () => this.#loadClientRuntime(),
            }),
        });
        // {§mcp-declarative-skills}
        seam.registerModuleAction({
            name: "workspace.mcp.declaredSkills",
            scope: "workspace",
            residency: "none",
            inputSchema: actionInput({}),
            outputSchema: DECLARED_SKILLS_OUTPUT,
            handler: (params, context) => executeDeclaredSkillsAction({
                workspaceId: workspaceIdentityOf(context).workspaceId,
                params,
                env: this.#env,
                workspacePaths: (wsId) => this.#paths(wsId),
                invokeList: (identity) => this.#handleOrThrow().invoke("list", {}, identity),
            }),
        });
        // {§mcp-event-watch}
        seam.registerModuleAction({
            name: "workspace.mcp.events.watch",
            scope: "workspace",
            residency: "required",
            inputSchema: actionInput({
                server: NONEMPTY_STRING,
                event: NONEMPTY_STRING,
                query: OPEN_OBJECT,
                unwatch: { type: "boolean" },
            }, ["server", "event"]),
            outputSchema: EVENTS_WATCH_OUTPUT,
            handler: (params, context) => this.#watchEvents(workspaceIdentityOf(context).workspaceId, params),
        });
        seam.registerModuleAction({
            name: "service.mcp.secrets.list",
            scope: "daemon",
            residency: "none",
            inputSchema: actionInput({ alias: NONEMPTY_STRING }),
            outputSchema: OPEN_OBJECT,
            handler: (params, context) => {
                if (context.scope !== "daemon") throw new Error("service.mcp.secrets.list requires a daemon-scoped context.");
                return serviceSecretsList(secretsHost, params);
            },
        });
        seam.registerModuleAction({
            name: "service.mcp.secrets.set",
            scope: "daemon",
            residency: "none",
            inputSchema: actionInput({ alias: NONEMPTY_STRING, secrets: secretsMapSchema }, ["alias", "secrets"]),
            outputSchema: OPEN_OBJECT,
            handler: (params, context) => {
                if (context.scope !== "daemon") throw new Error("service.mcp.secrets.set requires a daemon-scoped context.");
                return serviceSecretsSet(secretsHost, params);
            },
        });
        seam.registerModuleAction({
            name: "service.mcp.secrets.unset",
            scope: "daemon",
            residency: "none",
            inputSchema: actionInput({ alias: NONEMPTY_STRING, keys: secretKeysArraySchema }, ["alias"]),
            outputSchema: OPEN_OBJECT,
            handler: (params, context) => {
                if (context.scope !== "daemon") throw new Error("service.mcp.secrets.unset requires a daemon-scoped context.");
                return serviceSecretsUnset(secretsHost, params);
            },
        });
        seam.registerModuleAction({
            name: "workspace.mcp.secrets.list",
            scope: "workspace",
            residency: "none",
            inputSchema: actionInput({ alias: NONEMPTY_STRING }),
            outputSchema: OPEN_OBJECT,
            handler: (params, context) => workspaceSecretsList(secretsHost, workspaceIdentityOf(context).workspaceId, params),
        });
        seam.registerModuleAction({
            name: "workspace.mcp.secrets.set",
            scope: "workspace",
            residency: "none",
            inputSchema: actionInput({ alias: NONEMPTY_STRING, secrets: secretsMapSchema }, ["alias", "secrets"]),
            outputSchema: OPEN_OBJECT,
            handler: (params, context) => workspaceSecretsSet(secretsHost, workspaceIdentityOf(context).workspaceId, params),
        });
        seam.registerModuleAction({
            name: "workspace.mcp.secrets.unset",
            scope: "workspace",
            residency: "none",
            inputSchema: actionInput({ alias: NONEMPTY_STRING, keys: secretKeysArraySchema }, ["alias"]),
            outputSchema: OPEN_OBJECT,
            handler: (params, context) => workspaceSecretsUnset(secretsHost, workspaceIdentityOf(context).workspaceId, params),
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
        const affectedTargets = new Map<string, { readonly workspaceId: number; readonly target: string }>();
        for (const [key, watcher] of [...this.#backgroundEventWatchers]) {
            if (!predicate(watcher)) continue;
            this.#backgroundEventWatchers.delete(key);
            watcher.abort.abort(new Error("MCP background event watch stopped."));
            affectedTargets.set(`${watcher.workspaceId}\0${watcher.target}`, {
                workspaceId: watcher.workspaceId,
                target: watcher.target,
            });
        }
        const sink = this.#passiveStreamSink();
        for (const [targetKey, { workspaceId, target }] of affectedTargets) {
            const stillWatched = [...this.#backgroundEventWatchers.values()].some(
                (w) => w.workspaceId === workspaceId && w.target === target,
            );
            if (!stillWatched) {
                this.#passiveAppendQueues.delete(targetKey);
                if (sink !== undefined) {
                    void sink.close({ workspaceId, target }).catch(() => undefined);
                }
            }
        }
    }

    // {§mcp-event-watch} Idempotent passive background SEP-3415 event watcher feeding passiveStreams.append.
    async #watchEvents(
        workspaceId: number,
        params: Readonly<Record<string, unknown>>,
    ): Promise<{ readonly watching: boolean; readonly target: string }> {
        assertActionKeys(params, ["server", "event", "query", "unwatch"]);
        const server = requiredString(params, "server");
        const event = requiredString(params, "event");
        if (params.query !== undefined && !isRecord(params.query)) {
            throw actionError("parameters-invalid", 400, "'query' must be a JSON object.", {
                field: "query",
                retryable: false,
            });
        }
        if (params.unwatch !== undefined && typeof params.unwatch !== "boolean") {
            throw actionError("parameters-invalid", 400, "'unwatch' must be a boolean.", {
                field: "unwatch",
                retryable: false,
            });
        }
        const target = `${server}:///events/${encodeURIComponent(event)}`;
        if (params.unwatch === true) {
            if (params.query === undefined) {
                this.#abortBackgroundWatchers(
                    (w) => w.workspaceId === workspaceId && w.server === server && w.event === event,
                );
            } else {
                const queryKey = canonicalQueryJson(params.query);
                this.#abortBackgroundWatchers(
                    (w) =>
                        w.workspaceId === workspaceId
                        && w.server === server
                        && w.event === event
                        && w.queryKey === queryKey,
                );
            }
            return { watching: false, target };
        }
        if (this.#closed) return { watching: false, target };
        const attachment = this.#attachments.get(workspaceId)?.get(server);
        if (attachment === undefined || attachment.kind !== "active") {
            return { watching: false, target };
        }
        const connection = attachment.connection;
        const queryObj = isRecord(params.query) ? params.query : undefined;
        const queryKey = canonicalQueryJson(queryObj ?? {});
        const key = `${workspaceId}\0${server}\0${event}\0${queryKey}`;
        const existing = this.#backgroundEventWatchers.get(key);
        if (existing !== undefined) {
            if (existing.connection === connection && !existing.abort.signal.aborted) {
                return { watching: true, target };
            }
            this.#backgroundEventWatchers.delete(key);
            existing.abort.abort(new Error("MCP background event watch replaced."));
        }
        let descriptor = (attachment.executor.catalog.events ?? []).find((ev) => ev.name === event);
        if (descriptor === undefined) {
            descriptor = (await connection.listEvents().catch(() => [])).find((ev) => ev.name === event);
        }
        if (descriptor === undefined || this.#closed) {
            return { watching: false, target };
        }
        const raced = this.#backgroundEventWatchers.get(key);
        if (raced !== undefined && raced.connection === connection && !raced.abort.signal.aborted) {
            return { watching: true, target };
        }
        const abort = new AbortController();
        const watcher: BackgroundEventWatcher = {
            key,
            workspaceId,
            server,
            event,
            queryKey,
            target,
            connection,
            abort,
        };
        this.#backgroundEventWatchers.set(key, watcher);
        const targetQueueKey = `${workspaceId}\0${target}`;
        const eventArgs = queryObj !== undefined && Object.keys(queryObj).length > 0 ? queryObj : undefined;
        void connection.driveEvent({
            descriptor,
            ...(eventArgs === undefined ? {} : { arguments: eventArgs }),
            signal: abort.signal,
            passive: true,
            onEvent: async (occurrence) => {
                if (abort.signal.aborted) return;
                const sink = this.#passiveStreamSink();
                if (sink === undefined) return;
                const line = `${JSON.stringify(occurrence)}\n`;
                const prev = this.#passiveAppendQueues.get(targetQueueKey) ?? Promise.resolve();
                const next = prev
                    .catch(() => undefined)
                    .then(async () => {
                        if (abort.signal.aborted) return;
                        await sink.append({
                            workspaceId,
                            target,
                            content: line,
                            mimetype: "application/x-ndjson",
                            mode: "append",
                        });
                    });
                this.#passiveAppendQueues.set(targetQueueKey, next);
                await next;
            },
            onTerminated: () => {
                if (this.#backgroundEventWatchers.get(key) === watcher) {
                    this.#abortBackgroundWatchers((w) => w === watcher);
                }
            },
        }).catch(() => {
            if (this.#backgroundEventWatchers.get(key) === watcher) {
                this.#backgroundEventWatchers.delete(key);
            }
        });
        return { watching: true, target };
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

    // The attachment keeps the exact symbolic definition; resolved launch values never enter state.
    async #prepareAttachment(
        workspaceId: number,
        binding: McpBinding,
        connection?: ServerConnection,
        oauthRedirectUrl?: string,
        signal?: AbortSignal,
        stagedWorkspaceSecrets?: Readonly<Record<string, string>>,
        oauthSubject?: string,
    ): Promise<Attachment> {
        const { alias, definition } = binding;
        signal?.throwIfAborted();
        this.#assertOpen();
        // {§mcp-configuration} — the operator's settings for this alias; a bad one isolates this server.
        let settings: ToolPolicy;
        try {
            settings = serverSettings(alias, this.#env);
        } catch (cause) {
            throw actionError("server-settings-invalid", 422, `MCP server '${alias}' has invalid operator settings: ${cause instanceof Error ? cause.message : String(cause)}`, {
                server: alias, retryable: false,
            }, cause);
        }
        const rt = await this.#loadClientRuntime();
        let candidate = connection;
        let redactValues: string[] = [];
        const started = performance.now();
        try {
            const environment = await this.#workspaceEnvironment(workspaceId);
            signal?.throwIfAborted();
            this.#assertOpen();
            // {§mcp-module} — a configured server inherits the operator's environment beneath the
            // workspace layer, as every MCP client launches one; the model's command ceiling is not its base.
            const needsDefaultCwd = candidate === undefined && definition.type === "stdio" && definition.cwd === undefined;
            const symbolic = JSON.stringify(definition);
            const needsStateDir = needsDefaultCwd || (
                candidate === undefined
                && (symbolic.includes("${PLURNK_STATE_DIR}") || symbolic.includes("${env:PLURNK_STATE_DIR}"))
            );
            const stateDir = needsStateDir ? await this.#stateDirectory(workspaceId, `${OWNER}/${alias}`) : undefined;
            const cwd = needsDefaultCwd ? stateDir : undefined;
            signal?.throwIfAborted();
            this.#assertOpen();
            const { projectRoot, workspaceName = "default" } = await this.#paths(workspaceId);
            signal?.throwIfAborted();
            this.#assertOpen();
            const operatorScoped = binding.origin !== undefined
                ? binding.origin === "host" && this.#isOperatorDefinition(workspaceId, alias, definition)
                : this.#isOperatorDefinition(workspaceId, alias, definition);
            // {§mcp-configuration} {§mcp-secrets} Host-origin operator definitions expand `${NAME}`
            // against the operator environment overlaid with workspace/service runtime env; non-host
            // definitions (`service`, `workspace`, `.agents/mcp.json`) isolate `PLURNK_*` and model provider
            // credentials via `operatorEnvironment(this.#env)`. Per-server encrypted MCP secrets overlay both
            // `<alias>`'s stdio launch environment and `${NAME}` expansion with workspace > service precedence
            // (service secrets never enter workspace-masked or `.agents/mcp.json` definitions).
            const serverSecrets = await this.#secretsFor(workspaceId, binding, stagedWorkspaceSecrets);
            const secretDigest = computeSecretDigest(serverSecrets);
            signal?.throwIfAborted();
            this.#assertOpen();
            const launchBaseEnv = environment(this.#operatorEnvironment(this.#env));
            const baseExpansionEnv = operatorScoped ? environment(this.#env) : launchBaseEnv;
            const effectiveLaunchBaseEnv = Object.keys(serverSecrets).length === 0
                ? launchBaseEnv
                : { ...launchBaseEnv, ...serverSecrets };
            const expansionEnv = Object.keys(serverSecrets).length === 0
                ? baseExpansionEnv
                : { ...baseExpansionEnv, ...serverSecrets };
            redactValues = [
                ...Object.values(serverSecrets),
                ...Object.entries(expansionEnv).flatMap(([name, value]) =>
                    value !== undefined && (symbolic.includes(`\${${name}}`) || symbolic.includes(`\${env:${name}}`)) ? [value] : []),
            ];
            if (!operatorScoped) {
                await assertWorkspaceDefinitionPolicy(this.#env, alias, definition);
            }
            let enforcePublicOnly = false;
            let enforceHttpsOnly = false;
            let allowedHosts: readonly string[] | null = null;
            if (!operatorScoped) {
                try {
                    enforcePublicOnly = publicOnly(this.#env);
                    enforceHttpsOnly = httpsOnly(this.#env);
                    allowedHosts = mcpHosts(this.#env);
                } catch (cause) {
                    if (!(cause instanceof ConfigurationError)) throw cause;
                    enforcePublicOnly = true;
                    enforceHttpsOnly = true;
                    allowedHosts = [];
                }
            }
            let serverBinding: ServerBinding;
            try {
                serverBinding = resolveServerBinding({
                    alias,
                    definition,
                    workspaceSettings: settings,
                    operatorSettings: settings,
                    operatorScoped,
                    workspaceName,
                    expansionEnv,
                });
            } catch (cause) {
                if (cause instanceof ModuleActionError) throw cause;
                throw actionError("server-settings-invalid", 422, `MCP server '${alias}' has invalid binding settings: ${cause instanceof Error ? cause.message : String(cause)}`, {
                    server: alias, retryable: false,
                }, cause);
            }
            const syntheticContext = {
                workspaceName,
                sessionName: serverBinding.defaultSession,
                projectRoot,
                stateDir,
            };
            const authActive = this.#isAuthActive();
            const resolvedGrant =
                oauthRedirectUrl === undefined
                    ? await this.#grantCoord.resolveForWorkspace(workspaceId, binding, {
                          credentialsRequired: authActive,
                          ...(oauthSubject === undefined ? {} : { subject: oauthSubject }),
                      })
                    : undefined;
            const grant = resolvedGrant?.grant;
            const subjectScopedOAuth = authActive && resolvedGrant?.isServiceGrant !== true;
            const effectiveGrantSubject = oauthSubject ?? resolvedGrant?.grantSubject;
            const runtimeSession =
                workspaceId > 0 && this.#startSeam !== undefined
                    ? await this.#startSeam.readSession({ workspaceId, identity: { name: "_plurnk" } }).catch(() => null)
                    : null;
            const defaultWorkloadSubject =
                runtimeSession !== null &&
                typeof runtimeSession.workloadSubject === "string" &&
                runtimeSession.workloadSubject.length > 0
                    ? runtimeSession.workloadSubject
                    : workspaceId > 0
                      ? `agent/workspace-${workspaceId}`
                      : "agent/service";
            signal?.throwIfAborted();
            this.#assertOpen();
            const launchEnv = withSyntheticEnv(effectiveLaunchBaseEnv, syntheticContext);
            const resolvedExpansionEnv = withSyntheticEnv(expansionEnv, syntheticContext);
            candidate ??= new rt.ServerConnection(definition, this.#env, {
                alias,
                ...(oauthRedirectUrl === undefined ? {} : { oauthRedirectUrl }),
                ...(grant === undefined ? {} : { oauthGrant: grant }),
                ...(effectiveGrantSubject === undefined ? {} : { oauthGrantSubject: effectiveGrantSubject }),
                ...(authActive ? { requireCallerPrincipal: true } : {}),
                ...(subjectScopedOAuth
                    ? {
                          subjectScopedOAuth: true,
                          resolveSubjectOAuthGrant: (sub: string) =>
                              this.#grantCoord.loadFromScope(workspaceId, binding, sub),
                      }
                    : {}),
                ...(cwd === undefined ? {} : { cwd }),
                ...(enforcePublicOnly ? { publicOnly: true } : {}),
                ...(enforceHttpsOnly ? { httpsOnly: true } : {}),
                ...(allowedHosts === null ? {} : { allowedHosts }),
                tracePropagation:
                    settings.tracePropagation !== undefined
                        ? settings.tracePropagation
                        : definition.type === "stdio"
                          ? true
                          : tracePropagation(this.#env),
                ...(definition.type === "stdio" ? { watchdog: this.#watchdogFor(workspaceId, rt) } : {}),
                workloadIdentity: () => this.#workloadIdentity?.face() ?? null,
                defaultWorkloadSubject,
                resident: serverBinding.resident,
                ...(serverBinding.resident
                    ? {
                          sample: ((params, reqSignal) =>
                              this.#openWork.sample({
                                  server: alias,
                                  binding: serverBinding,
                                  params,
                                  signal: reqSignal,
                              })) satisfies NonNullable<ServerConnectionOptions["sample"]>,
                      }
                    : {}),
                onResourceUpdated: (uri) => {
                    void this.#resourceSchemes.get(candidate!)?.notifyResourceUpdated(uri);
                },
                environment: launchEnv,
                expansionEnv: resolvedExpansionEnv,
                onCatalogChanged: (error) => {
                    if (error !== null) {
                        console.error(`MCP server '${alias}' catalog refresh failed:`, error);
                        return;
                    }
                    if (this.#closed) return;
                    this.#dirty.set(this.#pendingKey(workspaceId, alias), Symbol());
                    this.#scheduleCatalogRefresh(workspaceId, alias);
                },
                onInfrastructureError: (error) => {
                    console.error(`MCP server '${alias}' infrastructure failure:`, error);
                },
                onAuthorizationRequired: () => {
                    const key = this.#pendingKey(workspaceId, alias);
                    if (this.#closed || this.#challenged.has(key)) return;
                    this.#challenged.add(key);
                    this.#dirty.set(key, Symbol());
                    this.#scheduleCatalogRefresh(workspaceId, alias);
                },
            });
            this.#connections.add(candidate);
            const callerContext = (wsId: number, sessId: number) =>
                this.#openWork.resolveCallerContext(wsId, sessId, workspaceName);
            const executor = new rt.McpExecutor(
                { runtime: alias, glyph: "🔌" },
                candidate,
                () => this.#retain(workspaceId),
                { tools: settings.tools },
                callerContext,
            );
            const availability = await executor.requireAvailable(signal);
            signal?.throwIfAborted();
            const passiveStreams = this.#passiveStreamSink();
            const scheme = new rt.McpResources(
                alias,
                candidate,
                executor.catalog,
                callerContext,
                serverBinding.resident,
                this.#resourceSchemes.get(candidate),
                passiveStreams,
            );
            this.#resourceSchemes.set(candidate, scheme);
            return {
                alias,
                ...(binding.origin === undefined ? {} : { origin: binding.origin }),
                ...(secretDigest.length === 0 ? {} : { secretDigest }),
                kind: "active",
                definition,
                connection: candidate,
                executor,
                resident: serverBinding.resident,
                runtime: {
                    namespaceOwner: OWNER,
                    decl: rt.runtimeDecl(
                        alias,
                        rt.runtimeServerSummary(alias, executor.catalog),
                        rt.runtimeDetails(alias, executor.catalog),
                    ),
                    executor,
                    availability,
                    scheme,
                },
            };
        } catch (cause) {
            const elapsedMs = Math.round(performance.now() - started);
            const fallbackDigest = computeSecretDigest(await this.#secretsFor(workspaceId, binding).catch(() => ({})));
            if (!signal?.aborted && cause instanceof rt.AuthorizationRequiredError && candidate !== undefined) {
                return {
                    alias,
                    ...(binding.origin === undefined ? {} : { origin: binding.origin }),
                    ...(fallbackDigest.length === 0 ? {} : { secretDigest: fallbackDigest }),
                    kind: "authorization-required",
                    definition,
                    connection: candidate,
                    authorizationUrl: cause.authorizationUrl,
                };
            }
            let closeCause: unknown;
            if (connection === undefined && candidate !== undefined) {
                try {
                    await this.#closeOwned([candidate]);
                } catch (error) {
                    closeCause = error;
                }
            }
            if (signal?.aborted) {
                if (closeCause !== undefined) throw new AggregateError([signal.reason, closeCause], "MCP preparation cancellation and cleanup failed.");
                throw signal.reason;
            }
            if (cause instanceof ModuleActionError && closeCause === undefined) throw cause;
            throw rt.preparationError(alias, definition, definition.type === "streamable-http" ? definition.authorization : undefined, cause, closeCause, {
                elapsedMs,
                timeoutMs: connectTimeoutMs(this.#env),
                ...(rt.isClientCredentialsRejection(cause)
                    ? {}
                    : (candidate?.preparationDiagnostic(cause) ?? rt.describePreparationCause(cause, redactValues))),
            });
        }
    }

    // {§functionality-adapter} two-phase preparation: reuse unchanged live
    // attachments, prepare the rest, and hand the coordinator runtimes and
    // outcomes; commit adopts the set and closes what it no longer uses, abort
    // closes only what this attempt opened.
    async #prepare(preparation: FunctionalityPreparation<McpServerDefinition, Snapshot>): Promise<FunctionalityPrepared<RuntimeRegistration, Snapshot>> {
        preparation.signal.throwIfAborted();
        this.#assertOpen();
        const { workspaceId, enabled, failure, force, signal } = preparation;
        this.#identities.set(workspaceId, { workspaceId });
        this.#retainWorkspace.set(workspaceId, preparation.retain);
        const previous = preparation.previous ?? new Map<string, Attachment>();
        const stagedSecretsByAlias = new Map<string, Readonly<Record<string, string>>>();
        for (const admission of preparation.admissions) {
            const patch = readAdmissionSecrets(admission.preparation);
            if (patch !== undefined) stagedSecretsByAlias.set(admission.alias, patch);
        }
        const nextSecretDigests = new Map<string, string>();
        for (const [name, value] of enabled) {
            const binding = bindingOf(name, value);
            const secrets = await this.#secretsFor(workspaceId, binding, stagedSecretsByAlias.get(name)).catch(() => ({}));
            nextSecretDigests.set(name, computeSecretDigest(secrets));
        }
        for (const [name, attachment] of previous) {
            const next = enabled.get(name);
            const nextDefinition = next === undefined ? undefined : bindingOf(name, next);
            const secretChanged = (attachment.secretDigest ?? "") !== (nextSecretDigests.get(name) ?? "");
            if (nextDefinition === undefined || force === name || !sameBinding(attachment, nextDefinition) || secretChanged) {
                const activeRequests = attachmentConnection(attachment)?.activeRequests ?? 0;
                if (activeRequests > 0) throw actionError(
                    "server-busy", 409,
                    `MCP server '${name}' has ${activeRequests} active request(s).`,
                    { server: name, activeRequests, retryable: true },
                );
            }
        }
        const next = new Map<string, Attachment>();
        const outcomes = new Map<string, FunctionalityOutcome>();
        const fresh: ConnectedAttachment[] = [];
        const consumedPending = new Map<string, PendingAuthorization>();
        const refreshed = new Map<string, symbol | undefined>();
        // {§mcp-host-composition} The aliases this preparation connects afresh or signs in, which answer any refusal.
        const answered = new Set<string>();
        try {
            // {§mcp-setup} — every server that needs a connection or a catalog is prepared at once, so a
            // workspace waits for its slowest server, not for the sum of them.
            const plans = [...enabled].map(([name, value]) => {
                const key = this.#pendingKey(workspaceId, name);
                const binding = bindingOf(name, value);
                const secretDigest = nextSecretDigests.get(name) ?? "";
                const existing = previous.get(name);
                const pending = this.#pending.get(key);
                const heldConnection = existing === undefined ? undefined : attachmentConnection(existing);
                const settledBinding = existing !== undefined && force !== name && sameBinding(existing, binding)
                    && (existing.secretDigest ?? "") === secretDigest
                    && pending?.prepared === undefined && pending?.authorized !== true;
                // {§mcp-host-composition} A server that refused a call for want of a sign-in awaits one on the connection
                // it holds, whatever its catalog still lists.
                const mode = settledBinding && this.#challenged.has(key) && existing?.kind === "active" && heldConnection !== undefined ? "challenged"
                    : settledBinding && !this.#dirty.has(key) && (existing?.kind !== "unavailable" || failure === "reject") ? "reuse"
                        : pending?.prepared !== undefined && sameBinding(pending, binding) && (pending.prepared.secretDigest ?? "") === secretDigest ? "pending"
                            : settledBinding && existing.kind === "active" && heldConnection !== undefined ? "catalog"
                                : "connect";
                if (mode === "pending" || mode === "connect") answered.add(key);
                const authorized = mode === "connect" && pending?.authorized === true && sameBinding(pending, binding);
                return { name, key, invalidation: this.#dirty.get(key), binding, secretDigest, existing, pending, heldConnection, mode, authorized };
            });
            const preparing = new Set(plans.filter(({ mode }) => mode === "catalog" || mode === "connect").map(({ name }) => name));
            const reportPreparing = (): void => preparation.progress(plans.map(({ name }) => name).filter((name) => preparing.has(name)));
            if (preparing.size > 0) reportPreparing();
            const settled = await Promise.allSettled(plans.map(async (plan): Promise<Attachment> => {
                signal.throwIfAborted();
                if (plan.mode === "reuse") return plan.existing!;
                if (plan.mode === "pending") return plan.pending!.prepared!;
                if (plan.mode === "challenged") {
                    return {
                        ...plan.binding,
                        ...(plan.secretDigest.length === 0 ? {} : { secretDigest: plan.secretDigest }),
                        kind: "authorization-required",
                        connection: plan.heldConnection!,
                        authorizationUrl: undefined,
                    };
                }
                try {
                    if (plan.mode === "catalog") {
                        // {§mcp-setup} — only the catalog is dirty: the executor is
                        // rebuilt on the connection the alias already holds. No second process is
                        // spawned, so neither abort nor commit has anything of this alias to close
                        // (#429).
                        try {
                            return await this.#prepareAttachment(
                                workspaceId,
                                plan.binding,
                                plan.heldConnection,
                                undefined,
                                signal,
                                stagedSecretsByAlias.get(plan.name),
                            );
                        } catch (cause) {
                            if (signal.aborted) throw cause;
                            this.#assertOpen();
                            if (isDeterministicMcpFailure(cause)) {
                                refreshed.set(plan.key, plan.invalidation);
                            }
                            console.error(`MCP server '${plan.name}' catalog refresh failed; the current catalog stays in service:`, cause);
                            return plan.existing!;
                        }
                    }
                    try {
                        return await this.#prepareAttachment(
                            workspaceId,
                            plan.binding,
                            plan.authorized ? plan.pending!.connection : undefined,
                            undefined,
                            signal,
                            stagedSecretsByAlias.get(plan.name),
                        );
                    } catch (cause) {
                        if (signal.aborted) throw cause;
                        this.#assertOpen();
                        if (failure === "reject") throw cause;
                        const rt = await this.#loadClientRuntime();
                        const refusal = cause instanceof ModuleActionError ? cause : rt.preparationError(plan.name, plan.binding.definition, undefined, cause);
                        console.error(`MCP server '${plan.name}' unavailable: ${refusal.problem.detail}`, refusal.cause ?? refusal);
                        return {
                            ...plan.binding,
                            ...(plan.secretDigest.length === 0 ? {} : { secretDigest: plan.secretDigest }),
                            kind: "unavailable",
                            problem: structuredClone(refusal.problem),
                        };
                    }
                } finally {
                    preparing.delete(plan.name);
                    if (preparing.size > 0 && !signal.aborted) reportPreparing();
                }
            }));
            // Preserve each failure after joining all aliases; one cancellation must not hide another's cleanup failure.
            const rejections = new Set<unknown>();
            for (const [index, plan] of plans.entries()) {
                const result = settled[index];
                if (result.status === "rejected") {
                    rejections.add(result.reason);
                    continue;
                }
                const attachment = result.value;
                if (plan.mode === "pending") consumedPending.set(plan.name, plan.pending!);
                if (plan.mode === "connect") {
                    // Only a connection this attempt opened is the attempt's to close on abort.
                    if (plan.authorized) consumedPending.set(plan.name, plan.pending!);
                    else if (attachment.kind !== "unavailable") fresh.push(attachment);
                }
                next.set(plan.name, attachment);
                if (attachment !== plan.existing) refreshed.set(plan.key, plan.invalidation);
            }
            if (rejections.size === 1) throw rejections.values().next().value;
            if (rejections.size > 1) throw new AggregateError(rejections, "MCP workspace preparation failed.");
        } catch (cause) {
            const cleanup = [...await Promise.allSettled(fresh.map(({ connection }) => this.#closeOwned([connection])))];
            const failures = cleanup.flatMap((result) => result.status === "rejected" ? errorsOf(result.reason) : []);
            if (failures.length > 0) throw new AggregateError([cause, ...failures], "MCP workspace preparation and cleanup failed.");
            throw cause;
        }
        for (const [name, attachment] of next) {
            switch (attachment.kind) {
                case "active": outcomes.set(name, { state: "active", detail: activeDetail(attachment) }); break;
                case "unavailable": outcomes.set(name, { state: "unavailable", problem: attachment.problem }); break;
                case "authorization-required": outcomes.set(name, {
                    state: "authorization-required",
                    authorization: attachment.authorizationUrl === undefined ? {} : { url: attachment.authorizationUrl },
                }); break;
            }
        }
        const needsUnavailableHelper = [...next.values()].some((attachment) => attachment.kind !== "active");
        const rt = needsUnavailableHelper ? await this.#loadClientRuntime() : undefined;
        const runtimes = [...next.values()].map((attachment) => attachment.kind === "active" ? attachment.runtime : rt!.unavailableRuntime(attachment));
        const published: {
            removed: Array<{ key: string; pending: PendingAuthorization; registered: boolean }>;
            added: Array<{ key: string; pending: PendingAuthorization }>;
        } = { removed: [], added: [] };
        return {
            runtimes,
            documents: [],
            outcomes,
            snapshot: next,
            // {§functionality-coordinator} The connected set and the pending register go live together,
            // synchronously; the undo restores both if the registry rolls back.
            publish: () => {
                const before = this.#attachments.get(workspaceId);
                this.#attachments.set(workspaceId, next);
                for (const [name, pending] of consumedPending) {
                    const key = this.#pendingKey(workspaceId, name);
                    const registered = this.#pending.get(key) === pending;
                    if (registered) this.#pending.delete(key);
                    published.removed.push({ key, pending, registered });
                }
                // {§oauth-continuation} A client's challenge is independent of the published connection.
                for (const [key, pending] of this.#pending) {
                    if (!key.startsWith(`${workspaceId}:`)) continue;
                    const rest = key.slice(`${workspaceId}:`.length);
                    const subSep = rest.indexOf("\0");
                    const name = subSep >= 0 ? rest.slice(0, subSep) : rest;
                    const current = next.get(name);
                    if (subSep >= 0 && current !== undefined && sameBinding(current, pending) && force !== name) {
                        continue;
                    }
                    if (current !== undefined && current.kind !== "active" && sameBinding(current, pending)
                        && (force !== name || (current.kind === "authorization-required" && current.authorizationUrl === undefined))) continue;
                    this.#pending.delete(key);
                    published.removed.push({ key, pending, registered: true });
                }
                for (const [name, attachment] of next) {
                    if (attachment.kind !== "authorization-required" || attachment.authorizationUrl === undefined) continue;
                    const key = this.#pendingKey(workspaceId, name);
                    if (this.#pending.has(key)) continue;
                    const pending: PendingAuthorization = {
                        alias: attachment.alias,
                        ...(attachment.origin === undefined ? {} : { origin: attachment.origin }),
                        definition: attachment.definition,
                        connection: attachment.connection,
                        releaseWorkspace: this.#retain(workspaceId),
                    };
                    this.#pending.set(key, pending);
                    published.added.push({ key, pending });
                }
                const wantsResidentLease = [...next.values()].some(
                    (attachment) => attachment.kind === "active" && attachment.resident === true,
                );
                let acquiredResidentLease: (() => void) | undefined;
                if (wantsResidentLease && !this.#residentLeases.has(workspaceId)) {
                    acquiredResidentLease = this.#retain(workspaceId);
                    this.#residentLeases.set(workspaceId, acquiredResidentLease);
                }
                return () => {
                    if (acquiredResidentLease !== undefined) {
                        if (this.#residentLeases.get(workspaceId) === acquiredResidentLease) {
                            this.#residentLeases.delete(workspaceId);
                        }
                        acquiredResidentLease();
                    }
                    for (const { key, pending } of published.added) {
                        if (this.#pending.get(key) === pending) this.#pending.delete(key);
                        pending.releaseWorkspace();
                    }
                    for (const { key, pending, registered } of published.removed) if (registered) this.#pending.set(key, pending);
                    published.added = [];
                    published.removed = [];
                    if (before === undefined) this.#attachments.delete(workspaceId);
                    else this.#attachments.set(workspaceId, before);
                };
            },
            commit: async () => {
                for (const [alias, patch] of stagedSecretsByAlias) {
                    await this.#secretStore.set(workspaceId, alias, patch, null);
                }
                const wantsResidentLease = [...next.values()].some(
                    (attachment) => attachment.kind === "active" && attachment.resident === true,
                );
                if (!wantsResidentLease) {
                    const release = this.#residentLeases.get(workspaceId);
                    if (release !== undefined) {
                        this.#residentLeases.delete(workspaceId);
                        release();
                    }
                }
                // {§mcp-setup} A published snapshot acknowledges only
                // its captured invalidation, never a newer notification or an aborted candidate.
                for (const [key, invalidation] of refreshed) {
                    if (this.#dirty.get(key) === invalidation) this.#clearCatalogRefresh(key);
                }
                for (const key of this.#dirty.keys()) {
                    if (key.startsWith(`${workspaceId}:`) && !next.has(key.slice(`${workspaceId}:`.length))) {
                        this.#clearCatalogRefresh(key);
                    }
                }
                // {§mcp-host-composition} A fresh connection or an accepted sign-in answers a refusal; withdrawal forgets it.
                for (const key of [...this.#challenged]) {
                    if (key.startsWith(`${workspaceId}:`) && (answered.has(key) || !next.has(key.slice(`${workspaceId}:`.length)))) {
                        this.#challenged.delete(key);
                    }
                }
                // {§mcp-event-watch} Retire passive background event watchers when their server disconnects, re-prepares, or drops the event.
                this.#abortBackgroundWatchers((w) => {
                    if (w.workspaceId !== workspaceId) return false;
                    const current = next.get(w.server);
                    if (current === undefined || current.kind !== "active" || current.connection !== w.connection) {
                        return true;
                    }
                    return !(current.executor.catalog.events ?? []).some((ev) => ev.name === w.event);
                });
                const retained = new Set([...next.values()].flatMap((attachment) => attachmentConnection(attachment) ?? []));
                const pendingConnections = new Set([...this.#pending.values()].map(({ connection }) => connection));
                const obsolete = [...previous.values()]
                    .flatMap((attachment) => attachmentConnection(attachment) ?? [])
                    .filter((connection) => !retained.has(connection) && !pendingConnections.has(connection));
                for (const { pending } of published.removed) {
                    pending.releaseWorkspace();
                    if (!retained.has(pending.connection)) obsolete.push(pending.connection);
                }
                published.removed = [];
                if (obsolete.length > 0) {
                    try {
                        await this.#closeOwned(obsolete);
                    } catch (cause) {
                        throw actionError(
                            "obsolete-connection-close-failed",
                            500,
                            "The MCP capability change committed, but an obsolete connection did not close cleanly.",
                            { workspaceId, committed: true, retryable: false },
                            cause,
                        );
                    }
                }
            },
            abort: async () => {
                await this.#closeOwned(fresh.map(({ connection }) => connection));
            },
        };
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
        this.#abortBackgroundWatchers(() => true);
        this.#passiveAppendQueues.clear();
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
