// {§mcp-setup} {§mcp-module} {§functionality-adapter} — Attachment preparation and two-phase workspace
// preparation (`prepareAttachment`, `prepareWorkspace`) extracted from `Module` (#1900).

import type {
    FunctionalityOutcome,
    FunctionalityPreparation,
    FunctionalityPrepared,
    McpServerDefinition,
    WorkspaceCapabilityIdentity,
} from "@plurnk/plurnk-contracts";
import type { RuntimeRegistration } from "@plurnk/plurnk-execs";
import type { ModuleSetupSeam } from "@plurnk/plurnk-modules";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import type ServerConnection from "./client.ts";
import type { ServerConnectionOptions } from "./client.ts";
import type * as ClientRuntimeModule from "./client-runtime.ts";
import type { StdioWatchdog } from "./stdioWatchdog.ts";
import {
    connectTimeoutMs,
    httpsOnly,
    mcpHosts,
    publicOnly,
    serverSettings,
    tracePropagation,
    type ToolPolicy,
} from "./config.ts";
import {
    resolveServerBinding,
    withSyntheticEnv,
    type OpenWorkCoordinator,
    type ServerBinding,
    type StartSeam,
} from "./openWork.ts";
import type McpResources from "./McpResources.ts";
import type { PassiveStreamSink } from "./McpResources.ts";
import type SecretStore from "./secretStore.ts";
import { computeSecretDigest } from "./secretStore.ts";
import {
    OWNER,
    ModuleActionError,
    actionError,
    activeDetail,
    attachmentConnection,
    bindingOf,
    errorsOf,
    isDeterministicMcpFailure,
    sameBinding,
    type Attachment,
    type ConnectedAttachment,
    type McpBinding,
    type PendingAuthorization,
    type Snapshot,
} from "./attachment.ts";
import type { GrantCoordinator } from "./oauthHosts.ts";
import { assertWorkspaceDefinitionPolicy } from "./moduleHelpers.ts";
import { readAdmissionSecrets } from "./secretsActions.ts";

export interface McpPreparationHost {
    readonly env: NodeJS.ProcessEnv;
    readonly isClosed: () => boolean;
    readonly assertOpen: () => void;
    readonly loadClientRuntime: () => Promise<typeof ClientRuntimeModule>;
    readonly workspaceEnvironment: (workspaceId: number) => Promise<(base: NodeJS.ProcessEnv) => NodeJS.ProcessEnv>;
    readonly operatorEnvironment: (source: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
    readonly stateDirectory: (workspaceId: number, owner: string) => Promise<string>;
    readonly workspacePaths: (workspaceId: number) => Promise<{ readonly projectRoot: string | null; readonly workspaceName?: string }>;
    readonly isOperatorDefinition: (workspaceId: number, alias: string, definition: McpServerDefinition) => boolean;
    readonly secretsFor: (
        workspaceId: number,
        binding: McpBinding,
        stagedWorkspaceSecrets?: Readonly<Record<string, string>>,
    ) => Promise<Readonly<Record<string, string>>>;
    readonly isAuthActive: () => boolean;
    readonly grantCoord: GrantCoordinator;
    readonly startSeam: () => StartSeam | undefined;
    readonly watchdogFor: (workspaceId: number, rt: typeof ClientRuntimeModule) => StdioWatchdog;
    readonly workloadIdentity: () => ModuleSetupSeam["workloadIdentity"] | undefined;
    readonly openWork: OpenWorkCoordinator;
    readonly resourceSchemes: WeakMap<ServerConnection, McpResources>;
    readonly connections: Set<ServerConnection>;
    readonly pendingKey: (workspaceId: number, name: string, subject?: string) => string;
    readonly dirty: Map<string, symbol>;
    readonly challenged: Set<string>;
    readonly scheduleCatalogRefresh: (workspaceId: number, name: string, attempt?: number) => void;
    readonly clearCatalogRefresh: (key: string) => void;
    readonly retain: (workspaceId: number) => () => void;
    readonly passiveStreamSink: () => PassiveStreamSink | undefined;
    readonly closeOwned: (connections: readonly ServerConnection[]) => Promise<void>;
    readonly identities: Map<number, WorkspaceCapabilityIdentity>;
    readonly retainWorkspace: Map<number, () => () => void>;
    readonly attachments: Map<number, Snapshot>;
    readonly pending: Map<string, PendingAuthorization>;
    readonly residentLeases: Map<number, () => void>;
    readonly secretStore: SecretStore;
    readonly abortBackgroundWatchers: (
        predicate: (watcher: { readonly workspaceId: number; readonly server: string; readonly event: string; readonly connection: ServerConnection }) => boolean,
    ) => void;
}

export const prepareMcpAttachment = async (
    host: McpPreparationHost,
    workspaceId: number,
    binding: McpBinding,
    connection?: ServerConnection,
    oauthRedirectUrl?: string,
    signal?: AbortSignal,
    stagedWorkspaceSecrets?: Readonly<Record<string, string>>,
    oauthSubject?: string,
): Promise<Attachment> => {
    const { alias, definition } = binding;
    signal?.throwIfAborted();
    host.assertOpen();
    let settings: ToolPolicy;
    try {
        settings = serverSettings(alias, host.env);
    } catch (cause) {
        throw actionError("server-settings-invalid", 422, `MCP server '${alias}' has invalid operator settings: ${cause instanceof Error ? cause.message : String(cause)}`, {
            server: alias, retryable: false,
        }, cause);
    }
    const rt = await host.loadClientRuntime();
    let candidate = connection;
    let redactValues: string[] = [];
    const started = performance.now();
    try {
        const environment = await host.workspaceEnvironment(workspaceId);
        signal?.throwIfAborted();
        host.assertOpen();
        const needsDefaultCwd = candidate === undefined && definition.type === "stdio" && definition.cwd === undefined;
        const symbolic = JSON.stringify(definition);
        const needsStateDir = needsDefaultCwd || (
            candidate === undefined
            && (symbolic.includes("${PLURNK_STATE_DIR}") || symbolic.includes("${env:PLURNK_STATE_DIR}"))
        );
        const stateDir = needsStateDir ? await host.stateDirectory(workspaceId, `${OWNER}/${alias}`) : undefined;
        const cwd = needsDefaultCwd ? stateDir : undefined;
        signal?.throwIfAborted();
        host.assertOpen();
        const { projectRoot, workspaceName = "default" } = await host.workspacePaths(workspaceId);
        signal?.throwIfAborted();
        host.assertOpen();
        const operatorScoped = binding.origin !== undefined
            ? binding.origin === "host" && host.isOperatorDefinition(workspaceId, alias, definition)
            : host.isOperatorDefinition(workspaceId, alias, definition);
        const serverSecrets = await host.secretsFor(workspaceId, binding, stagedWorkspaceSecrets);
        const secretDigest = computeSecretDigest(serverSecrets);
        signal?.throwIfAborted();
        host.assertOpen();
        const launchBaseEnv = environment(host.operatorEnvironment(host.env));
        const baseExpansionEnv = operatorScoped ? environment(host.env) : launchBaseEnv;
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
            await assertWorkspaceDefinitionPolicy(host.env, alias, definition);
        }
        let enforcePublicOnly = false;
        let enforceHttpsOnly = false;
        let allowedHosts: readonly string[] | null = null;
        if (!operatorScoped) {
            try {
                enforcePublicOnly = publicOnly(host.env);
                enforceHttpsOnly = httpsOnly(host.env);
                allowedHosts = mcpHosts(host.env);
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
        const authActive = host.isAuthActive();
        const resolvedGrant =
            oauthRedirectUrl === undefined
                ? await host.grantCoord.resolveForWorkspace(workspaceId, binding, {
                      credentialsRequired: authActive,
                      ...(oauthSubject === undefined ? {} : { subject: oauthSubject }),
                  })
                : undefined;
        const grant = resolvedGrant?.grant;
        const subjectScopedOAuth = authActive && resolvedGrant?.isServiceGrant !== true;
        const effectiveGrantSubject = oauthSubject ?? resolvedGrant?.grantSubject;
        const startSeam = host.startSeam();
        const runtimeSession =
            workspaceId > 0 && startSeam !== undefined
                ? await startSeam.readSession({ workspaceId, identity: { name: "_plurnk" } }).catch(() => null)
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
        host.assertOpen();
        const launchEnv = withSyntheticEnv(effectiveLaunchBaseEnv, syntheticContext);
        const resolvedExpansionEnv = withSyntheticEnv(expansionEnv, syntheticContext);
        candidate ??= new rt.ServerConnection(definition, host.env, {
            alias,
            ...(oauthRedirectUrl === undefined ? {} : { oauthRedirectUrl }),
            ...(grant === undefined ? {} : { oauthGrant: grant }),
            ...(effectiveGrantSubject === undefined ? {} : { oauthGrantSubject: effectiveGrantSubject }),
            ...(authActive ? { requireCallerPrincipal: true } : {}),
            ...(subjectScopedOAuth
                ? {
                      subjectScopedOAuth: true,
                      resolveSubjectOAuthGrant: (sub: string) =>
                          host.grantCoord.loadFromScope(workspaceId, binding, sub),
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
                      : tracePropagation(host.env),
            ...(definition.type === "stdio" ? { watchdog: host.watchdogFor(workspaceId, rt) } : {}),
            workloadIdentity: () => host.workloadIdentity()?.face() ?? null,
            defaultWorkloadSubject,
            resident: serverBinding.resident,
            ...(serverBinding.resident
                ? {
                      sample: ((params, reqSignal) =>
                          host.openWork.sample({
                              server: alias,
                              binding: serverBinding,
                              params,
                              signal: reqSignal,
                          })) satisfies NonNullable<ServerConnectionOptions["sample"]>,
                  }
                : {}),
            onResourceUpdated: (uri) => {
                void host.resourceSchemes.get(candidate!)?.notifyResourceUpdated(uri);
            },
            environment: launchEnv,
            expansionEnv: resolvedExpansionEnv,
            onCatalogChanged: (error) => {
                if (error !== null) {
                    console.error(`MCP server '${alias}' catalog refresh failed:`, error);
                    return;
                }
                if (host.isClosed()) return;
                host.dirty.set(host.pendingKey(workspaceId, alias), Symbol());
                host.scheduleCatalogRefresh(workspaceId, alias);
            },
            onInfrastructureError: (error) => {
                console.error(`MCP server '${alias}' infrastructure failure:`, error);
            },
            onAuthorizationRequired: () => {
                const key = host.pendingKey(workspaceId, alias);
                if (host.isClosed() || host.challenged.has(key)) return;
                host.challenged.add(key);
                host.dirty.set(key, Symbol());
                host.scheduleCatalogRefresh(workspaceId, alias);
            },
        });
        host.connections.add(candidate);
        const callerContext = (wsId: number, sessId: number) =>
            host.openWork.resolveCallerContext(wsId, sessId, workspaceName);
        const executor = new rt.McpExecutor(
            { runtime: alias, glyph: "🔌" },
            candidate,
            () => host.retain(workspaceId),
            { tools: settings.tools },
            callerContext,
        );
        const availability = await executor.requireAvailable(signal);
        signal?.throwIfAborted();
        const passiveStreams = host.passiveStreamSink();
        const scheme = new rt.McpResources(
            alias,
            candidate,
            executor.catalog,
            callerContext,
            serverBinding.resident,
            host.resourceSchemes.get(candidate),
            passiveStreams,
        );
        host.resourceSchemes.set(candidate, scheme);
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
        const fallbackDigest = computeSecretDigest(await host.secretsFor(workspaceId, binding).catch(() => ({})));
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
                await host.closeOwned([candidate]);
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
            timeoutMs: connectTimeoutMs(host.env),
            ...(rt.isClientCredentialsRejection(cause)
                ? {}
                : (candidate?.preparationDiagnostic(cause) ?? rt.describePreparationCause(cause, redactValues))),
        });
    }
};

export const prepareMcpWorkspace = async (
    host: McpPreparationHost,
    preparation: FunctionalityPreparation<McpServerDefinition, Snapshot>,
): Promise<FunctionalityPrepared<RuntimeRegistration, Snapshot>> => {
    preparation.signal.throwIfAborted();
    host.assertOpen();
    const { workspaceId, enabled, failure, force, signal } = preparation;
    host.identities.set(workspaceId, { workspaceId });
    host.retainWorkspace.set(workspaceId, preparation.retain);
    const previous = preparation.previous ?? new Map<string, Attachment>();
    const stagedSecretsByAlias = new Map<string, Readonly<Record<string, string>>>();
    for (const admission of preparation.admissions) {
        const patch = readAdmissionSecrets(admission.preparation);
        if (patch !== undefined) stagedSecretsByAlias.set(admission.alias, patch);
    }
    const nextSecretDigests = new Map<string, string>();
    for (const [name, value] of enabled) {
        const binding = bindingOf(name, value);
        const secrets = await host.secretsFor(workspaceId, binding, stagedSecretsByAlias.get(name)).catch(() => ({}));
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
    const answered = new Set<string>();
    try {
        const plans = [...enabled].map(([name, value]) => {
            const key = host.pendingKey(workspaceId, name);
            const binding = bindingOf(name, value);
            const secretDigest = nextSecretDigests.get(name) ?? "";
            const existing = previous.get(name);
            const pending = host.pending.get(key);
            const heldConnection = existing === undefined ? undefined : attachmentConnection(existing);
            const settledBinding = existing !== undefined && force !== name && sameBinding(existing, binding)
                && (existing.secretDigest ?? "") === secretDigest
                && pending?.prepared === undefined && pending?.authorized !== true;
            const mode = settledBinding && host.challenged.has(key) && existing?.kind === "active" && heldConnection !== undefined ? "challenged"
                : settledBinding && !host.dirty.has(key) && (existing?.kind !== "unavailable" || failure === "reject") ? "reuse"
                    : pending?.prepared !== undefined && sameBinding(pending, binding) && (pending.prepared.secretDigest ?? "") === secretDigest ? "pending"
                        : settledBinding && existing.kind === "active" && heldConnection !== undefined ? "catalog"
                            : "connect";
            if (mode === "pending" || mode === "connect") answered.add(key);
            const authorized = mode === "connect" && pending?.authorized === true && sameBinding(pending, binding);
            return { name, key, invalidation: host.dirty.get(key), binding, secretDigest, existing, pending, heldConnection, mode, authorized };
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
                    try {
                        return await prepareMcpAttachment(
                            host,
                            workspaceId,
                            plan.binding,
                            plan.heldConnection,
                            undefined,
                            signal,
                            stagedSecretsByAlias.get(plan.name),
                        );
                    } catch (cause) {
                        if (signal.aborted) throw cause;
                        host.assertOpen();
                        if (isDeterministicMcpFailure(cause)) {
                            refreshed.set(plan.key, plan.invalidation);
                        }
                        console.error(`MCP server '${plan.name}' catalog refresh failed; the current catalog stays in service:`, cause);
                        return plan.existing!;
                    }
                }
                try {
                    return await prepareMcpAttachment(
                        host,
                        workspaceId,
                        plan.binding,
                        plan.authorized ? plan.pending!.connection : undefined,
                        undefined,
                        signal,
                        stagedSecretsByAlias.get(plan.name),
                    );
                } catch (cause) {
                    if (signal.aborted) throw cause;
                    host.assertOpen();
                    if (failure === "reject") throw cause;
                    const rt = await host.loadClientRuntime();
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
                if (plan.authorized) consumedPending.set(plan.name, plan.pending!);
                else if (attachment.kind !== "unavailable") fresh.push(attachment);
            }
            next.set(plan.name, attachment);
            if (attachment !== plan.existing) refreshed.set(plan.key, plan.invalidation);
        }
        if (rejections.size === 1) throw rejections.values().next().value;
        if (rejections.size > 1) throw new AggregateError(rejections, "MCP workspace preparation failed.");
    } catch (cause) {
        const cleanup = [...await Promise.allSettled(fresh.map(({ connection }) => host.closeOwned([connection])))];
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
    const rt = needsUnavailableHelper ? await host.loadClientRuntime() : undefined;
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
        publish: () => {
            const before = host.attachments.get(workspaceId);
            host.attachments.set(workspaceId, next);
            for (const [name, pending] of consumedPending) {
                const key = host.pendingKey(workspaceId, name);
                const registered = host.pending.get(key) === pending;
                if (registered) host.pending.delete(key);
                published.removed.push({ key, pending, registered });
            }
            for (const [key, pending] of host.pending) {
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
                host.pending.delete(key);
                published.removed.push({ key, pending, registered: true });
            }
            for (const [name, attachment] of next) {
                if (attachment.kind !== "authorization-required" || attachment.authorizationUrl === undefined) continue;
                const key = host.pendingKey(workspaceId, name);
                if (host.pending.has(key)) continue;
                const pending: PendingAuthorization = {
                    alias: attachment.alias,
                    ...(attachment.origin === undefined ? {} : { origin: attachment.origin }),
                    definition: attachment.definition,
                    connection: attachment.connection,
                    releaseWorkspace: host.retain(workspaceId),
                };
                host.pending.set(key, pending);
                published.added.push({ key, pending });
            }
            const wantsResidentLease = [...next.values()].some(
                (attachment) => attachment.kind === "active" && attachment.resident === true,
            );
            let acquiredResidentLease: (() => void) | undefined;
            if (wantsResidentLease && !host.residentLeases.has(workspaceId)) {
                acquiredResidentLease = host.retain(workspaceId);
                host.residentLeases.set(workspaceId, acquiredResidentLease);
            }
            return () => {
                if (acquiredResidentLease !== undefined) {
                    if (host.residentLeases.get(workspaceId) === acquiredResidentLease) {
                        host.residentLeases.delete(workspaceId);
                    }
                    acquiredResidentLease();
                }
                for (const { key, pending } of published.added) {
                    if (host.pending.get(key) === pending) host.pending.delete(key);
                    pending.releaseWorkspace();
                }
                for (const { key, pending, registered } of published.removed) if (registered) host.pending.set(key, pending);
                published.added = [];
                published.removed = [];
                if (before === undefined) host.attachments.delete(workspaceId);
                else host.attachments.set(workspaceId, before);
            };
        },
        commit: async () => {
            for (const [alias, patch] of stagedSecretsByAlias) {
                await host.secretStore.set(workspaceId, alias, patch, null);
            }
            const wantsResidentLease = [...next.values()].some(
                (attachment) => attachment.kind === "active" && attachment.resident === true,
            );
            if (!wantsResidentLease) {
                const release = host.residentLeases.get(workspaceId);
                if (release !== undefined) {
                    host.residentLeases.delete(workspaceId);
                    release();
                }
            }
            for (const [key, invalidation] of refreshed) {
                if (host.dirty.get(key) === invalidation) host.clearCatalogRefresh(key);
            }
            for (const key of host.dirty.keys()) {
                if (key.startsWith(`${workspaceId}:`) && !next.has(key.slice(`${workspaceId}:`.length))) {
                    host.clearCatalogRefresh(key);
                }
            }
            for (const key of [...host.challenged]) {
                if (key.startsWith(`${workspaceId}:`) && (answered.has(key) || !next.has(key.slice(`${workspaceId}:`.length)))) {
                    host.challenged.delete(key);
                }
            }
            host.abortBackgroundWatchers((w) => {
                if (w.workspaceId !== workspaceId) return false;
                const current = next.get(w.server);
                if (current === undefined || current.kind !== "active" || current.connection !== w.connection) {
                    return true;
                }
                return !(current.executor.catalog.events ?? []).some((ev) => ev.name === w.event);
            });
            const retained = new Set([...next.values()].flatMap((attachment) => attachmentConnection(attachment) ?? []));
            const pendingConnections = new Set([...host.pending.values()].map(({ connection }) => connection));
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
                    await host.closeOwned(obsolete);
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
            await host.closeOwned(fresh.map(({ connection }) => connection));
        },
    };
};
