// {§oauth-continuation} OAuth grant caching, persistence, and service/workspace continuation host wiring.
import { isDeepStrictEqual } from "node:util";
import {
    Validator,
    type FunctionalityFamilyHandle,
} from "@plurnk/plurnk-contracts";
import type { ModuleSetupSeam } from "@plurnk/plurnk-modules";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import type ServerConnection from "./client.ts";
import type * as ClientRuntimeModule from "./client-runtime.ts";
import { httpsOnly, mcpHosts, publicOnly } from "./config.ts";
import type GrantStore from "./grantStore.ts";
import type { GrantScope, StoredGrantEntry } from "./grantStore.ts";
import type SecretStore from "./secretStore.ts";
import type { OAuthGrant } from "./oauth.ts";
import type { Attachment, McpBinding } from "./attachment.ts";
import type { PendingServiceAuthorization, ServiceContinuationHost } from "./continuation.ts";
import { assertWorkspaceDefinitionPolicy } from "./moduleHelpers.ts";

export interface ResolvedOAuthGrant {
    readonly grant: OAuthGrant;
    readonly grantSubject?: string;
    readonly isServiceGrant: boolean;
}

export class GrantCoordinator {
    readonly grants = new Map<string, StoredGrantEntry>();
    readonly #grantStore: () => GrantStore;
    readonly #isClosed: () => boolean;

    constructor(grantStore: () => GrantStore, isClosed: () => boolean) {
        this.#grantStore = grantStore;
        this.#isClosed = isClosed;
    }

    static key(scope: GrantScope, alias: string, subject?: string): string {
        return subject === undefined ? `${scope}:${alias}` : `${scope}:${alias}\0${subject}`;
    }

    async loadFromScope(scope: GrantScope, binding: McpBinding, subject?: string): Promise<OAuthGrant | undefined> {
        const key = GrantCoordinator.key(scope, binding.alias, subject);
        const held = this.grants.get(key);
        if (held !== undefined) {
            if (!isDeepStrictEqual(held.definition, binding.definition)) {
                this.grants.delete(key);
                await this.#grantStore().delete(scope, binding.alias, subject);
                return undefined;
            }
            return held.grant.signedIn ? held.grant : undefined;
        }
        const stored = await this.#grantStore().load(scope, binding.alias, subject);
        if (stored === undefined) return undefined;
        if (!isDeepStrictEqual(stored.definition, binding.definition) || !stored.grant.signedIn) {
            await this.#grantStore().delete(scope, binding.alias, subject);
            return undefined;
        }
        stored.grant.onChange = () => this.#persist(scope, stored, subject);
        this.grants.set(key, stored);
        return stored.grant;
    }

    async resolveForWorkspace(
        workspaceId: number,
        binding: McpBinding,
        options?: { readonly credentialsRequired?: boolean; readonly subject?: string },
    ): Promise<ResolvedOAuthGrant | undefined> {
        if (options?.credentialsRequired !== true) {
            const workspaceGrant = await this.loadFromScope(workspaceId, binding);
            if (workspaceGrant !== undefined) {
                return { grant: workspaceGrant, isServiceGrant: false };
            }
            if (binding.origin !== "workspace") {
                try {
                    const serviceGrant = await this.loadFromScope("service", binding);
                    if (serviceGrant !== undefined) {
                        return { grant: serviceGrant, isServiceGrant: true };
                    }
                } catch {
                    return undefined;
                }
            }
            return undefined;
        }

        if (binding.origin !== "workspace") {
            try {
                const serviceGrant = await this.loadFromScope("service", binding);
                if (serviceGrant !== undefined) {
                    return { grant: serviceGrant, isServiceGrant: true };
                }
            } catch {
                // Fall through to per-subject workspace grants.
            }
        }

        if (options.subject !== undefined) {
            const subGrant = await this.loadFromScope(workspaceId, binding, options.subject);
            return subGrant === undefined
                ? undefined
                : { grant: subGrant, grantSubject: options.subject, isServiceGrant: false };
        }

        // Catalog preparation when no caller subject is active: reuse any valid subject grant for catalog discovery.
        const prefix = `${workspaceId}:${binding.alias}\0`;
        for (const [k, held] of this.grants.entries()) {
            if (!k.startsWith(prefix)) continue;
            const sub = k.slice(prefix.length);
            if (isDeepStrictEqual(held.definition, binding.definition) && held.grant.signedIn) {
                return { grant: held.grant, grantSubject: sub, isServiceGrant: false };
            }
        }
        const storedSubjects = await this.#grantStore().loadAllSubjects(workspaceId, binding.alias);
        for (const stored of storedSubjects) {
            if (!isDeepStrictEqual(stored.definition, binding.definition) || !stored.grant.signedIn) {
                await this.#grantStore().delete(workspaceId, binding.alias, stored.subject);
                continue;
            }
            const k = GrantCoordinator.key(workspaceId, binding.alias, stored.subject);
            stored.grant.onChange = () => this.#persist(workspaceId, stored, stored.subject);
            this.grants.set(k, stored);
            return { grant: stored.grant, grantSubject: stored.subject, isServiceGrant: false };
        }
        return undefined;
    }

    async grantFor(workspaceId: number, binding: McpBinding): Promise<OAuthGrant | undefined> {
        return (await this.resolveForWorkspace(workspaceId, binding))?.grant;
    }

    async record(scope: GrantScope, entry: StoredGrantEntry, subject?: string): Promise<void> {
        const effectiveSubject = subject ?? entry.subject;
        const storedEntry: StoredGrantEntry = effectiveSubject === undefined ? entry : { ...entry, subject: effectiveSubject };
        const key = GrantCoordinator.key(scope, entry.alias, effectiveSubject);
        storedEntry.grant.onChange = () => this.#persist(scope, storedEntry, effectiveSubject);
        this.grants.set(key, storedEntry);
        await this.#grantStore().save(scope, storedEntry, effectiveSubject);
    }

    deleteCached(scope: GrantScope, alias: string, subject?: string): void {
        if (subject !== undefined) {
            this.grants.delete(GrantCoordinator.key(scope, alias, subject));
            return;
        }
        this.grants.delete(GrantCoordinator.key(scope, alias));
        const prefix = `${scope}:${alias}\0`;
        for (const key of [...this.grants.keys()]) {
            if (key.startsWith(prefix)) this.grants.delete(key);
        }
    }

    clear(): void {
        this.grants.clear();
    }

    #persist(scope: GrantScope, entry: StoredGrantEntry, subject?: string): void {
        if (this.#isClosed()) return;
        const key = GrantCoordinator.key(scope, entry.alias, subject);
        if (this.grants.get(key)?.grant !== entry.grant) return;
        if (entry.grant.signedIn) {
            void this.#grantStore().save(scope, entry, subject).catch((error: unknown) => {
                console.error(`MCP server '${entry.alias}' OAuth grant persistence failed:`, error);
            });
            return;
        }
        this.grants.delete(key);
        void this.#grantStore().delete(scope, entry.alias, subject).catch((error: unknown) => {
            console.error(`MCP server '${entry.alias}' OAuth grant removal failed:`, error);
        });
    }
}

export const createServiceContinuationHost = (args: {
    readonly env: NodeJS.ProcessEnv;
    readonly isClosed: () => boolean;
    readonly assertOpen: () => void;
    readonly servicePending: Map<string, PendingServiceAuthorization>;
    readonly authorizing: Set<string>;
    readonly handleOrThrow: () => FunctionalityFamilyHandle;
    readonly loadClientRuntime: () => Promise<typeof ClientRuntimeModule>;
    readonly readServiceEnvironment: (() => ModuleSetupSeam["readServiceEnvironment"]) | undefined;
    readonly secretStore: () => SecretStore;
    readonly operatorEnvironment: ModuleSetupSeam["operatorEnvironment"];
    readonly connections: Set<ServerConnection>;
    readonly recordServiceGrant: (entry: StoredGrantEntry) => Promise<void>;
    readonly attachments: Map<number, ReadonlyMap<string, Attachment>>;
    readonly challenged: Set<string>;
    readonly dirty: Map<string, symbol>;
    readonly pendingKey: (workspaceId: number, name: string) => string;
    readonly closeOwned: (connections: readonly ServerConnection[]) => Promise<void>;
}): ServiceContinuationHost => ({
    isClosed: args.isClosed,
    servicePending: args.servicePending,
    authorizing: args.authorizing,
    readServiceDefinition: async (alias) => {
        const listed = await args.handleOrThrow().invoke("list", {}, { scope: "service" });
        const entry = Validator.assertFunctionalityListResult(listed.body).definitions.find(
            (item) => item.alias === alias && item.state !== "disabled",
        );
        if (entry === undefined) return null;
        return {
            alias: entry.alias,
            origin: entry.origin,
            definition: Validator.assertMcpServerDefinition(entry.definition),
        };
    },
    createServiceOAuthConnection: async (alias, origin, definition, redirectUrl) => {
        args.assertOpen();
        const operatorScoped = origin === "host";
        const serviceScoped = origin === "service";
        if (!operatorScoped) {
            await assertWorkspaceDefinitionPolicy(args.env, alias, definition);
        }
        let enforcePublicOnly = false;
        let enforceHttpsOnly = false;
        let allowedHosts: readonly string[] | null = null;
        if (!operatorScoped) {
            try {
                enforcePublicOnly = publicOnly(args.env);
                enforceHttpsOnly = httpsOnly(args.env);
                allowedHosts = mcpHosts(args.env);
            } catch (cause) {
                if (!(cause instanceof ConfigurationError)) throw cause;
                enforcePublicOnly = true;
                enforceHttpsOnly = true;
                allowedHosts = [];
            }
        }
        const rt = await args.loadClientRuntime();
        const serviceEnvReader = args.readServiceEnvironment?.();
        const serviceOverlay = serviceEnvReader === undefined ? null : await serviceEnvReader();
        const serviceSecrets = operatorScoped || serviceScoped
            ? await args.secretStore().loadForDefinition("service", alias, definition)
            : {};
        const sanitizedBase = args.operatorEnvironment(args.env);
        const rawServiceLaunchEnv = serviceOverlay === null
            ? sanitizedBase
            : serviceOverlay(sanitizedBase);
        const serviceLaunchEnv = Object.keys(serviceSecrets).length === 0
            ? rawServiceLaunchEnv
            : { ...rawServiceLaunchEnv, ...serviceSecrets };
        const baseServiceExpansionEnv = operatorScoped
            ? (serviceOverlay === null ? args.env : serviceOverlay(args.env))
            : rawServiceLaunchEnv;
        const serviceExpansionEnv = Object.keys(serviceSecrets).length === 0
            ? baseServiceExpansionEnv
            : { ...baseServiceExpansionEnv, ...serviceSecrets };
        const connection = new rt.ServerConnection(definition, args.env, {
            alias,
            oauthRedirectUrl: redirectUrl,
            environment: serviceLaunchEnv,
            expansionEnv: serviceExpansionEnv,
            ...(enforcePublicOnly ? { publicOnly: true } : {}),
            ...(enforceHttpsOnly ? { httpsOnly: true } : {}),
            ...(allowedHosts === null ? {} : { allowedHosts }),
        });
        args.connections.add(connection);
        return connection;
    },
    recordServiceGrant: args.recordServiceGrant,
    refreshServiceWorkspaces: async (alias) => {
        for (const [workspaceId, snapshot] of args.attachments) {
            const current = snapshot.get(alias);
            if (current === undefined || current.origin === "workspace") continue;
            const key = args.pendingKey(workspaceId, alias);
            args.challenged.delete(key);
            args.dirty.set(key, Symbol());
        }
        await args.handleOrThrow().refreshAll?.({ gate: "try" });
    },
    closeOwned: args.closeOwned,
});
