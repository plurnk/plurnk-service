// {§operator-config-precedence} {§operator-config-workspace-settings} {§session-model-selection}
// Dedicated client-only configuration plane (`service.config.{list,set,unset}`,
// `workspace.config.{list,set,unset}`, and `session.config.{list,set,unset}`), separate from `env:///`.
// Enforces ConfigPolicy's hard floor and fail-safe `PLURNK_SERVICE_CLIENT_CONFIG` allowlist, isolates
// secrets into ServiceSecretStore (never SQLite), and synchronizes service overrides with OperatorEnvCascade and warm workspaces.

import {
    Validator,
    isRecord,
    type ApplicationConfigPolicy,
    type ConfigEntry,
    type ConfigListQuery,
    type ConfigListResult,
    type ConfigMutationResult,
    type JsonSchema,
    type ProposalPolicy,
    type SessionVisibility,
} from "@plurnk/plurnk-contracts";
import { ConfigurationError, isPublicUrl } from "@plurnk/plurnk-meta";
import type { ModuleActionRegistration } from "@plurnk/plurnk-modules";
import { providerEgressPolicyFromEnv } from "@plurnk/plurnk-providers";
import ConfigPolicy, { type SessionConfigKey } from "../config/ConfigPolicy.ts";
import type { Db } from "../sql/Db.ts";
import type HostPaths from "../config/HostPaths.ts";
import OperatorConfig from "../config/OperatorConfig.ts";
import type { ServiceConfigOverride } from "../config/OperatorEnvCascade.ts";
import ProviderInstantiate from "../loop/ProviderInstantiate.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import ServiceSecretStore from "./ServiceSecretStore.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import ExecEnv from "../config/exec-env.ts";
import ClientInput from "./client-input.ts";
import { daemonFailure } from "./daemon-results.ts";

export interface ConfigCascadeBridge {
    readonly hostEnv: () => NodeJS.ProcessEnv;
    readonly hostSources: () => ReadonlyMap<string, string>;
    readonly hostEffective: () => ReadonlyMap<string, string>;
    readonly sources: () => ReadonlyMap<string, string>;
    readonly defaultsMap: () => ReadonlyMap<string, { readonly value: string; readonly owner: string }>;
    readonly setServiceEntries: (entries: ReadonlyMap<string, ServiceConfigOverride>) => void;
}

const isProviderEndpointUrlKey = (key: string): boolean =>
    key.startsWith("PLURNK_BASEURL_")
    || (key.startsWith("PLURNK_PROVIDERS_PROVIDER_") && key.endsWith("_BASE_URL"))
    || key === "OPENAI_BASE_URL"
    || key === "OPENAI_API_BASE"
    || key === "OLLAMA_BASE_URL"
    || key === "OLLAMA_HOST"
    || (!key.startsWith("PLURNK_") && key.endsWith("_BASE_URL"));

const assertClientEndpointUrlAllowed = async (
    key: string,
    value: string,
    hostEnv: NodeJS.ProcessEnv,
    options?: { readonly enforceAllowlist?: boolean },
): Promise<void> => {
    if (options?.enforceAllowlist === false) return;
    const trimmed = value.trim();
    if (trimmed.length === 0 || !isProviderEndpointUrlKey(key)) return;
    let policy: ReturnType<typeof providerEgressPolicyFromEnv>;
    try {
        policy = providerEgressPolicyFromEnv(hostEnv, "providers");
    } catch (cause) {
        if (cause instanceof Error) {
            const invalid = new ConfigurationError("PLURNK_PROVIDERS_PUBLIC_ONLY", cause.message, { cause });
            throw new OperationFailureError(Results.configurationFailure(invalid), { cause });
        }
        throw cause;
    }
    if (!policy.httpsOnly && !policy.publicOnly) return;
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new OperationFailureError(Results.failure(
            "daemon:config",
            "provider-url-forbidden",
            403,
            `${key} must be an absolute HTTP(S) URL.`,
            {},
            { key, retryable: false },
        ));
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new OperationFailureError(Results.failure(
            "daemon:config",
            "provider-url-forbidden",
            403,
            `${key} protocol '${parsed.protocol}' is forbidden by operator policy.`,
            {},
            { key, retryable: false },
        ));
    }
    if (policy.httpsOnly && parsed.protocol !== "https:") {
        throw new OperationFailureError(Results.failure(
            "daemon:config",
            "provider-url-forbidden",
            403,
            `${key} uses plain HTTP forbidden by PLURNK_PROVIDERS_HTTPS_ONLY=1.`,
            {},
            { key, retryable: false },
        ));
    }
    if (policy.publicOnly) {
        const allowed = await isPublicUrl(parsed.href, {
            protocols: policy.httpsOnly ? ["https:"] : ["http:", "https:"],
        });
        if (!allowed) {
            throw new OperationFailureError(Results.failure(
                "daemon:config",
                "provider-url-forbidden",
                403,
                `${key} targets a non-public address forbidden by PLURNK_PROVIDERS_PUBLIC_ONLY=1.`,
                {},
                { key, retryable: false },
            ));
        }
    }
};

const assertConfigParams = (
    params: Readonly<Record<string, unknown>>,
    requireValue: boolean,
): { readonly key: string; readonly value?: string; readonly secret?: boolean } => {
    const key = params.key;
    if (typeof key !== "string" || key.length === 0) {
        throw new OperationFailureError(Results.failure(
            "daemon:config",
            "config-key-invalid",
            400,
            "key must be a non-empty string.",
            {},
            { field: "key", retryable: false },
        ));
    }
    let secret: boolean | undefined;
    if (params.secret !== undefined) {
        if (typeof params.secret !== "boolean") {
            throw new OperationFailureError(Results.failure(
                "daemon:config",
                "config-value-invalid",
                400,
                "secret must be a boolean.",
                {},
                { field: "secret", retryable: false },
            ));
        }
        secret = params.secret;
    }
    if (!requireValue) return { key, ...(secret === undefined ? {} : { secret }) };
    const value = ConfigPolicy.validateValue(key, params.value);
    return { key, value, ...(secret === undefined ? {} : { secret }) };
};

const parseQuery = (params: Readonly<Record<string, unknown>>): ConfigListQuery => {
    try {
        return Validator.assertConfigListQuery(params);
    } catch (cause) {
        throw new OperationFailureError(Results.failure(
            "daemon:config",
            "config-query-invalid",
            400,
            cause instanceof Error ? cause.message : "Invalid configuration query.",
            {},
            { retryable: false },
        ), { cause });
    }
};

export interface ConfigChangedEvent {
    readonly workspaceId: number | null;
    readonly scope: "service" | "workspace";
    readonly key: string;
}

export interface SessionConfigSnapshot {
    readonly modelSelector: string | null;
    readonly childSelector: string | null;
    readonly persona: string | null;
    readonly explicitEffort: string | null;
    readonly proposalPolicy: ProposalPolicy | null;
    readonly visibility: SessionVisibility | null;
}

export interface SessionConfigDelegate {
    readonly read: (workspaceId: number, sessionId: number) => Promise<SessionConfigSnapshot>;
    readonly setModel: (workspaceId: number, sessionId: number, selector: string) => Promise<void>;
    readonly unsetModel: (workspaceId: number, sessionId: number) => Promise<boolean>;
    readonly setChildModel: (workspaceId: number, sessionId: number, selector: string) => Promise<void>;
    readonly unsetChildModel: (workspaceId: number, sessionId: number) => Promise<boolean>;
    readonly setPersona: (workspaceId: number, sessionId: number, persona: string) => Promise<void>;
    readonly unsetPersona: (workspaceId: number, sessionId: number) => Promise<boolean>;
    readonly setEffort: (workspaceId: number, sessionId: number, effort: string) => Promise<void>;
    readonly unsetEffort: (workspaceId: number, sessionId: number) => Promise<boolean>;
    readonly setProposalPolicy: (workspaceId: number, sessionId: number, policy: ProposalPolicy) => Promise<void>;
    readonly unsetProposalPolicy: (workspaceId: number, sessionId: number) => Promise<boolean>;
    readonly setVisibility: (workspaceId: number, sessionId: number, visibility: SessionVisibility) => Promise<void>;
    readonly unsetVisibility: (workspaceId: number, sessionId: number) => Promise<boolean>;
}

const redactEntryValue = (key: string, value: string, secret: boolean, env: NodeJS.ProcessEnv): string => {
    if (value.length === 0) return "";
    if (secret) return "<redacted>";
    return OperatorConfig.redactValue(key, value, env);
};

export default class ConfigService {
    readonly #db: Db;
    readonly #secrets: ServiceSecretStore;
    readonly #bridge: ConfigCascadeBridge | null;
    readonly #sessionDelegate: SessionConfigDelegate | null;
    readonly #onServiceConfigChanged: () => Promise<void>;
    readonly #onConfigChanged: ((event: ConfigChangedEvent) => Promise<void> | void) | undefined;
    // When Daemon runs standalone (without Service.main's OperatorEnvCascade, e.g. in tests),
    // track host baseline values for keys touched at service scope so unset and stop restore them cleanly.
    readonly #standaloneHostBaseline = new Map<string, string | undefined>();
    readonly #standaloneServiceEntries = new Map<string, ServiceConfigOverride>();
    readonly #activeServiceKeys = new Set<string>();

    constructor({
        db,
        hostPaths,
        bridge = null,
        sessionDelegate = null,
        onServiceConfigChanged,
        onConfigChanged,
    }: {
        readonly db: Db;
        readonly hostPaths: HostPaths;
        readonly bridge?: ConfigCascadeBridge | null;
        readonly sessionDelegate?: SessionConfigDelegate | null;
        readonly onServiceConfigChanged: () => Promise<void>;
        readonly onConfigChanged?: (event: ConfigChangedEvent) => Promise<void> | void;
    }) {
        this.#db = db;
        this.#secrets = new ServiceSecretStore(hostPaths);
        this.#bridge = bridge;
        this.#sessionDelegate = sessionDelegate;
        this.#onServiceConfigChanged = onServiceConfigChanged;
        this.#onConfigChanged = onConfigChanged;
        WorkspaceConfig.registerSecretLoader(this.#db, (workspaceId) => this.#secrets.loadWorkspace(workspaceId));
    }

    hostEnv(): NodeJS.ProcessEnv {
        if (this.#bridge !== null) return this.#bridge.hostEnv();
        if (this.#standaloneHostBaseline.size === 0) return process.env;
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const [key, baseline] of this.#standaloneHostBaseline) {
            if (baseline === undefined) delete env[key];
            else env[key] = baseline;
        }
        return env;
    }

    policy(): ApplicationConfigPolicy {
        const allowlist = ConfigPolicy.parseAllowlist(this.hostEnv());
        return {
            allowlist: [...allowlist],
            writable: ConfigPolicy.isAllowlistWritable(allowlist),
        };
    }

    // Load persisted non-secret rows from SQLite and encrypted secret rows from ServiceSecretStore.
    async loadServiceEntries(): Promise<Map<string, ServiceConfigOverride>> {
        const merged = new Map<string, ServiceConfigOverride>();
        if (this.#db.service_config_list !== undefined) {
            const rows = await this.#db.service_config_list.all<{ key: string; value: string }>();
            for (const { key, value } of rows) {
                if (ConfigPolicy.isHostOnly(key)) continue;
                merged.set(key, { value, secret: false });
            }
        }
        const secrets = await this.#secrets.load();
        for (const [key, value] of secrets) {
            if (ConfigPolicy.isHostOnly(key)) continue;
            merged.set(key, { value, secret: true });
        }
        return merged;
    }

    async loadWorkspaceEntries(workspaceId: number): Promise<Map<string, ServiceConfigOverride>> {
        const [raw, secrets] = await Promise.all([
            WorkspaceConfig.readRaw(this.#db, workspaceId),
            this.#secrets.loadWorkspace(workspaceId),
        ]);
        const merged = new Map<string, ServiceConfigOverride>();
        for (const [key, value] of raw) {
            if (ConfigPolicy.isHostOnly(key)) continue;
            merged.set(key, { value, secret: false });
        }
        for (const [key, value] of secrets) {
            if (ConfigPolicy.isHostOnly(key)) continue;
            merged.set(key, { value, secret: true });
        }
        return merged;
    }

    async workspaceOwnedKeys(workspaceId: number): Promise<{
        readonly keys: ReadonlySet<string>;
        readonly secretKeys: ReadonlySet<string>;
    }> {
        const entries = await this.loadWorkspaceEntries(workspaceId);
        const keys = new Set<string>();
        const secretKeys = new Set<string>();
        for (const [key, entry] of entries) {
            keys.add(key);
            if (entry.secret) secretKeys.add(key);
        }
        return { keys, secretKeys };
    }

    async clearWorkspaceSecrets(workspaceId: number): Promise<boolean> {
        return await this.#secrets.clearWorkspace(workspaceId);
    }

    async writeWorkspaceSecrets(workspaceId: number, secrets: ReadonlyMap<string, string>): Promise<void> {
        if (secrets.size === 0) return;
        await this.#secrets.setWorkspaceBatch(workspaceId, secrets);
    }

    serviceOwnedKeys(): ReadonlySet<string> {
        return this.#activeServiceKeys;
    }

    #registerActiveServiceSecrets(entries: ReadonlyMap<string, ServiceConfigOverride>): void {
        const secretNames: string[] = [];
        for (const [key, entry] of entries) {
            if (entry.secret) secretNames.push(key);
        }
        ExecEnv.registerRuntimeSecretKeys(secretNames);
    }

    // Apply persisted service entries during Daemon.start() and reload.
    async hydrate(options: { readonly notify?: boolean } = {}): Promise<void> {
        const entries = await this.loadServiceEntries();
        this.#activeServiceKeys.clear();
        for (const key of entries.keys()) this.#activeServiceKeys.add(key);
        this.#registerActiveServiceSecrets(entries);
        if (this.#bridge !== null) {
            this.#bridge.setServiceEntries(entries);
            if (options.notify !== false) await this.#onServiceConfigChanged();
            return;
        }
        this.#applyStandalone(entries);
        if (options.notify !== false) await this.#onServiceConfigChanged();
    }

    // Restore process.env baseline when a standalone daemon (without an external cascade) stops.
    restoreStandalone(): void {
        this.#activeServiceKeys.clear();
        ExecEnv.registerRuntimeSecretKeys([]);
        if (this.#bridge !== null || this.#standaloneHostBaseline.size === 0) return;
        for (const [key, baseline] of this.#standaloneHostBaseline) {
            if (baseline === undefined) delete process.env[key];
            else process.env[key] = baseline;
        }
        this.#standaloneHostBaseline.clear();
        this.#standaloneServiceEntries.clear();
        ProviderInstantiate.advanceGeneration();
    }

    #applyStandalone(entries: ReadonlyMap<string, ServiceConfigOverride>): void {
        const hostEnv = this.hostEnv();
        // Restore any key removed from service entries.
        for (const key of [...this.#standaloneServiceEntries.keys()]) {
            if (entries.has(key)) continue;
            const baseline = this.#standaloneHostBaseline.get(key);
            if (baseline === undefined) delete process.env[key];
            else process.env[key] = baseline;
            this.#standaloneHostBaseline.delete(key);
            this.#standaloneServiceEntries.delete(key);
        }
        for (const [key, entry] of entries) {
            if (ConfigPolicy.isHostOnly(key)) continue;
            if (!this.#standaloneHostBaseline.has(key)) {
                this.#standaloneHostBaseline.set(key, process.env[key]);
            }
            const hostValue = this.#standaloneHostBaseline.get(key);
            process.env[key] = ConfigPolicy.composeCeiling(key, hostValue, entry.value);
            this.#standaloneServiceEntries.set(key, entry);
        }
        if (entries.size > 0 || hostEnv !== process.env) {
            ProviderInstantiate.advanceGeneration();
        }
    }

    async #syncServiceEntries(entries: ReadonlyMap<string, ServiceConfigOverride>): Promise<void> {
        this.#activeServiceKeys.clear();
        for (const key of entries.keys()) this.#activeServiceKeys.add(key);
        this.#registerActiveServiceSecrets(entries);
        if (this.#bridge !== null) {
            this.#bridge.setServiceEntries(entries);
            await this.#onServiceConfigChanged();
            return;
        }
        this.#applyStandalone(entries);
        await this.#onServiceConfigChanged();
    }

    #serviceEntryView(
        key: string,
        serviceEntries: ReadonlyMap<string, ServiceConfigOverride>,
        hostEnv: NodeJS.ProcessEnv,
    ): ConfigEntry | null {
        const defaults = this.#bridge?.defaultsMap();
        const hostSources = this.#bridge?.hostSources();
        const hostEffective = this.#bridge?.hostEffective();
        const override = serviceEntries.get(key);
        const hostVal = hostEffective !== undefined ? hostEffective.get(key) : hostEnv[key];
        const rawEffective = process.env[key];
        const def = defaults?.get(key);

        if (override === undefined && rawEffective === undefined && def === undefined) return null;

        const secret = override?.secret === true || OperatorConfig.isSecretKey(key, hostEnv);
        const effectiveValue = override !== undefined
            ? ConfigPolicy.composeCeiling(key, hostVal, override.value)
            : (rawEffective ?? def?.value ?? "");
        const redactedValue = redactEntryValue(key, effectiveValue, secret, hostEnv);
        const editable = ConfigPolicy.checkEditable(key, "service", hostEnv, { secret }).ok;

        let origin: ConfigEntry["origin"];
        let source: string;
        let shadows: ConfigEntry["shadows"] | undefined;

        if (override !== undefined) {
            origin = "service";
            source = override.secret ? "service (secret)" : "service";
            const hostSource = hostSources?.get(key) ?? (hostVal !== undefined ? "process environment" : undefined);
            if (hostVal !== undefined && hostSource !== undefined && !hostSource.startsWith("defaults (") && effectiveValue !== hostVal) {
                shadows = {
                    origin: "host",
                    source: hostSource,
                    value: redactEntryValue(key, hostVal, secret, hostEnv),
                };
            }
        } else {
            const rawSource = this.#bridge?.sources().get(key)
                ?? (def !== undefined && rawEffective === def.value ? `defaults (${def.owner})` : "process environment");
            if (rawSource.startsWith("defaults (")) {
                origin = "default";
                source = rawSource;
            } else {
                origin = "host";
                source = rawSource;
            }
        }

        return {
            key,
            value: redactedValue,
            secret,
            origin,
            source,
            editable,
            ...(def === undefined ? {} : { owner: def.owner }),
            ...(shadows === undefined ? {} : { shadows }),
        };
    }

    inspectServiceKey(
        key: string,
        serviceEntries: ReadonlyMap<string, ServiceConfigOverride>,
    ): {
        readonly key: string;
        readonly secret: boolean;
        readonly configured: boolean;
        readonly origin?: "default" | "host" | "service";
        readonly source?: string;
        readonly value?: string;
        readonly editable: boolean;
    } {
        const hostEnv = this.hostEnv();
        const entry = this.#serviceEntryView(key, serviceEntries, hostEnv);
        const secret = entry?.secret ?? OperatorConfig.isSecretKey(key, hostEnv);
        const editable = entry?.editable ?? ConfigPolicy.checkEditable(key, "service", hostEnv, { secret }).ok;
        const rawEffective = process.env[key];
        const configured = entry !== null
            && (entry.origin === "service" || entry.origin === "host" || (rawEffective !== undefined && rawEffective.length > 0))
            && entry.value.length > 0;
        const origin = entry?.origin === "default" || entry?.origin === "host" || entry?.origin === "service"
            ? entry.origin
            : undefined;
        const isHostPathMetadata = key.startsWith("PLURNK_PROVIDERS_PROVIDER_") && key.endsWith("_API_KEY_FILE");
        return {
            key,
            secret,
            configured,
            ...(configured && origin !== undefined ? { origin } : {}),
            ...(configured && entry !== null && !isHostPathMetadata ? { source: entry.source } : {}),
            ...(configured && entry !== null && !isHostPathMetadata ? { value: entry.value } : {}),
            editable,
        };
    }

    inspectWorkspaceKey(
        key: string,
        workspaceEntries: ReadonlyMap<string, ServiceConfigOverride>,
        serviceEntries: ReadonlyMap<string, ServiceConfigOverride>,
    ): {
        readonly key: string;
        readonly secret: boolean;
        readonly configured: boolean;
        readonly origin?: "default" | "host" | "service" | "workspace";
        readonly source?: string;
        readonly value?: string;
        readonly editable: boolean;
    } {
        const hostEnv = this.hostEnv();
        const entry = this.#workspaceEntryView(key, workspaceEntries, serviceEntries, hostEnv);
        const secret = entry?.secret ?? OperatorConfig.isSecretKey(key, hostEnv);
        const editable = entry?.editable ?? ConfigPolicy.checkEditable(key, "workspace", hostEnv, { secret }).ok;
        const wsOverride = workspaceEntries.get(key);
        const rawEffective = wsOverride !== undefined ? wsOverride.value : process.env[key];
        const configured = entry !== null
            && (
                entry.origin === "workspace"
                || entry.origin === "service"
                || entry.origin === "host"
                || (rawEffective !== undefined && rawEffective.length > 0)
            )
            && entry.value.length > 0;
        const origin =
            entry?.origin === "default"
            || entry?.origin === "host"
            || entry?.origin === "service"
            || entry?.origin === "workspace"
                ? entry.origin
                : undefined;
        const isHostPathMetadata = key.startsWith("PLURNK_PROVIDERS_PROVIDER_") && key.endsWith("_API_KEY_FILE");
        return {
            key,
            secret,
            configured,
            ...(configured && origin !== undefined ? { origin } : {}),
            ...(configured && entry !== null && !isHostPathMetadata ? { source: entry.source } : {}),
            ...(configured && entry !== null && !isHostPathMetadata ? { value: entry.value } : {}),
            editable,
        };
    }

    async listService(rawQuery: Readonly<Record<string, unknown>> = {}): Promise<ConfigListResult> {
        const query = parseQuery(rawQuery);
        const hostEnv = this.hostEnv();
        const allowlist = ConfigPolicy.parseAllowlist(hostEnv);
        const serviceEntries = await this.loadServiceEntries();
        const defaults = this.#bridge?.defaultsMap();
        const providerCreds = ExecEnv.providerCredentialNames(hostEnv);

        const candidateKeys = new Set<string>();
        if (defaults !== undefined) {
            for (const key of defaults.keys()) candidateKeys.add(key);
        }
        for (const key of serviceEntries.keys()) candidateKeys.add(key);
        for (const key of Object.keys(process.env)) {
            if (
                key.startsWith("PLURNK_")
                || key.startsWith("OTEL_")
                || key === "TZ"
                || key === "OPENAI_BASE_URL"
                || key === "OLLAMA_BASE_URL"
                || key === "OLLAMA_HOST"
                || providerCreds.has(key)
                || ConfigPolicy.matchesAllowlist(key, allowlist, hostEnv)
            ) {
                candidateKeys.add(key);
            }
        }

        const term = query.query?.toLowerCase();
        const entries: ConfigEntry[] = [];
        for (const key of [...candidateKeys].toSorted()) {
            const entry = this.#serviceEntryView(key, serviceEntries, hostEnv);
            if (entry === null) continue;
            if (query.origin !== undefined && entry.origin !== query.origin) continue;
            if (query.editableOnly === true && !entry.editable) continue;
            if (term !== undefined && !entry.key.toLowerCase().includes(term) && !(entry.summary ?? "").toLowerCase().includes(term)) {
                continue;
            }
            entries.push(entry);
        }

        return Validator.assertConfigListResult({
            scope: "service",
            entries,
            allowlist: [...allowlist],
        });
    }

    async setService(
        key: string,
        rawValue: unknown,
        options: { readonly enforceAllowlist?: boolean; readonly secret?: boolean } = {},
    ): Promise<ConfigMutationResult> {
        const hostEnv = this.hostEnv();
        const existingSecrets = await this.#secrets.load();
        const requestedSecret = options.secret ?? (existingSecrets.has(key) ? true : undefined);
        const { secret } = ConfigPolicy.assertEditable(key, "service", hostEnv, {
            enforceAllowlist: options.enforceAllowlist,
            ...(requestedSecret === undefined ? {} : { secret: requestedSecret }),
        });
        const value = ConfigPolicy.validateValue(key, rawValue);
        await assertClientEndpointUrlAllowed(key, value, hostEnv, options);
        if (secret) {
            // Never persist secret values into SQLite; remove any stale plaintext row if present.
            if (this.#db.service_config_delete !== undefined) {
                await this.#db.service_config_delete.run({ key });
            }
            await this.#secrets.set(key, value);
        } else {
            await this.#db.service_config_put.run({ key, value });
            await this.#secrets.delete(key);
        }
        const entries = await this.loadServiceEntries();
        await this.#syncServiceEntries(entries);
        await this.#onConfigChanged?.({ workspaceId: null, scope: "service", key });
        const entry = this.#serviceEntryView(key, entries, this.hostEnv());
        return Validator.assertConfigMutationResult({
            scope: "service",
            key,
            entry,
            removed: false,
        });
    }

    async unsetService(
        key: string,
        options: { readonly enforceAllowlist?: boolean } = {},
    ): Promise<ConfigMutationResult> {
        const hostEnv = this.hostEnv();
        const existingSecrets = await this.#secrets.load();
        ConfigPolicy.assertEditable(key, "service", hostEnv, {
            enforceAllowlist: options.enforceAllowlist,
            ...(existingSecrets.has(key) ? { secret: true } : {}),
        });
        let removed = false;
        if (this.#db.service_config_get !== undefined) {
            const existing = await this.#db.service_config_get.get<{ key: string }>({ key });
            if (existing !== undefined) {
                await this.#db.service_config_delete.run({ key });
                removed = true;
            }
        }
        const secretDeletion = await this.#secrets.delete(key);
        if (secretDeletion.removed) removed = true;
        const entries = await this.loadServiceEntries();
        await this.#syncServiceEntries(entries);
        if (removed) {
            await this.#onConfigChanged?.({ workspaceId: null, scope: "service", key });
        }
        const entry = this.#serviceEntryView(key, entries, this.hostEnv());
        return Validator.assertConfigMutationResult({
            scope: "service",
            key,
            entry,
            removed,
        });
    }

    async assertWorkspaceExists(workspaceId: number): Promise<void> {
        const row = await this.#db.envelope_get_workspace.get<{ id: number }>({ id: workspaceId });
        if (row === undefined) {
            throw daemonFailure("daemon:workspace", "workspace-not-found", 404, `Workspace ${workspaceId} does not exist.`, {
                workspaceId,
            });
        }
    }

    #workspaceEntryView(
        key: string,
        workspaceEntries: ReadonlyMap<string, ServiceConfigOverride>,
        serviceEntries: ReadonlyMap<string, ServiceConfigOverride>,
        hostEnv: NodeJS.ProcessEnv,
    ): ConfigEntry | null {
        const base = this.#serviceEntryView(key, serviceEntries, hostEnv);
        const wsOverride = workspaceEntries.get(key);
        const secret = wsOverride?.secret === true || base?.secret === true || OperatorConfig.isSecretKey(key, hostEnv);
        const editable = ConfigPolicy.checkEditable(key, "workspace", hostEnv, { secret }).ok;

        if (wsOverride === undefined) {
            if (base === null) {
                return {
                    key,
                    value: "",
                    secret,
                    origin: "default",
                    source: "unset",
                    editable,
                };
            }
            return { ...base, editable };
        }

        const outerVal = process.env[key];
        const composed = ConfigPolicy.composeCeiling(key, outerVal, wsOverride.value);
        const shadows: ConfigEntry["shadows"] | undefined = base !== null && (base.origin === "host" || base.origin === "service")
            ? { origin: base.origin, source: base.source, value: base.value }
            : undefined;

        return {
            key,
            value: redactEntryValue(key, composed, secret, hostEnv),
            secret,
            origin: "workspace",
            source: wsOverride.secret ? "workspace (secret)" : "workspace",
            editable,
            ...(base?.owner === undefined ? {} : { owner: base.owner }),
            ...(shadows === undefined ? {} : { shadows }),
        };
    }

    async listWorkspace(workspaceId: number, rawQuery: Readonly<Record<string, unknown>> = {}): Promise<ConfigListResult> {
        const checkedId = ClientInput.assertId("workspace.config.list", "workspaceId", workspaceId);
        await this.assertWorkspaceExists(checkedId);
        const query = parseQuery(rawQuery);
        const hostEnv = this.hostEnv();
        const allowlist = ConfigPolicy.parseAllowlist(hostEnv);
        const [workspaceEntries, serviceEntries] = await Promise.all([
            this.loadWorkspaceEntries(checkedId),
            this.loadServiceEntries(),
        ]);

        const candidateKeys = new Set<string>(ConfigPolicy.WORKSPACE_CONFIG_KEYS);
        for (const key of workspaceEntries.keys()) candidateKeys.add(key);
        for (const [key, entry] of serviceEntries) {
            if (ConfigPolicy.isWorkspaceKey(key, hostEnv, { secret: entry.secret })) {
                candidateKeys.add(key);
            }
        }
        const providerCreds = ExecEnv.providerCredentialNames(hostEnv);
        for (const key of Object.keys(process.env)) {
            if (ConfigPolicy.isHostOnly(key)) continue;
            if (
                key.startsWith("PLURNK_MODEL_")
                || key.startsWith("PLURNK_BASEURL_")
                || key.startsWith("PLURNK_PROVIDERS_")
                || key === "OPENAI_BASE_URL"
                || key === "OLLAMA_BASE_URL"
                || key === "OLLAMA_HOST"
                || providerCreds.has(key)
            ) {
                candidateKeys.add(key);
            }
        }

        const term = query.query?.toLowerCase();
        const entries: ConfigEntry[] = [];
        for (const key of [...candidateKeys].toSorted()) {
            const entry = this.#workspaceEntryView(key, workspaceEntries, serviceEntries, hostEnv);
            if (entry === null) continue;
            if (query.origin !== undefined && entry.origin !== query.origin) continue;
            if (query.editableOnly === true && !entry.editable) continue;
            if (term !== undefined && !entry.key.toLowerCase().includes(term) && !(entry.summary ?? "").toLowerCase().includes(term)) {
                continue;
            }
            entries.push(entry);
        }

        return Validator.assertConfigListResult({
            scope: "workspace",
            entries,
            allowlist: [...allowlist],
        });
    }

    async setWorkspace(
        workspaceId: number,
        key: string,
        rawValue: unknown,
        options: { readonly secret?: boolean } = {},
    ): Promise<ConfigMutationResult> {
        const checkedId = ClientInput.assertId("workspace.config.set", "workspaceId", workspaceId);
        await this.assertWorkspaceExists(checkedId);
        const hostEnv = this.hostEnv();
        const existingWsSecrets = await this.#secrets.loadWorkspace(checkedId);
        const requestedSecret = options.secret ?? (existingWsSecrets.has(key) ? true : undefined);
        const { secret } = ConfigPolicy.assertEditable(key, "workspace", hostEnv, {
            ...(requestedSecret === undefined ? {} : { secret: requestedSecret }),
        });
        const value = ConfigPolicy.validateValue(key, rawValue);
        await assertClientEndpointUrlAllowed(key, value, hostEnv);
        if (secret) {
            await WorkspaceConfig.remove(this.#db, checkedId, key);
            await this.#secrets.setWorkspace(checkedId, key, value);
        } else {
            await WorkspaceConfig.put(this.#db, checkedId, key, value);
            await this.#secrets.deleteWorkspaceKey(checkedId, key);
        }
        ProviderInstantiate.advanceGeneration();
        await this.#onConfigChanged?.({ workspaceId: checkedId, scope: "workspace", key });
        const [workspaceEntries, serviceEntries] = await Promise.all([
            this.loadWorkspaceEntries(checkedId),
            this.loadServiceEntries(),
        ]);
        const entry = this.#workspaceEntryView(key, workspaceEntries, serviceEntries, hostEnv);
        return Validator.assertConfigMutationResult({
            scope: "workspace",
            key,
            entry,
            removed: false,
        });
    }

    async unsetWorkspace(workspaceId: number, key: string): Promise<ConfigMutationResult> {
        const checkedId = ClientInput.assertId("workspace.config.unset", "workspaceId", workspaceId);
        await this.assertWorkspaceExists(checkedId);
        const hostEnv = this.hostEnv();
        const existingWsSecrets = await this.#secrets.loadWorkspace(checkedId);
        ConfigPolicy.assertEditable(key, "workspace", hostEnv, {
            ...(existingWsSecrets.has(key) ? { secret: true } : {}),
        });
        const [removedPlain, secretDeletion] = await Promise.all([
            WorkspaceConfig.remove(this.#db, checkedId, key),
            this.#secrets.deleteWorkspaceKey(checkedId, key),
        ]);
        const removed = removedPlain || secretDeletion.removed;
        if (removed) {
            ProviderInstantiate.advanceGeneration();
            await this.#onConfigChanged?.({ workspaceId: checkedId, scope: "workspace", key });
        }
        const [workspaceEntries, serviceEntries] = await Promise.all([
            this.loadWorkspaceEntries(checkedId),
            this.loadServiceEntries(),
        ]);
        const entry = this.#workspaceEntryView(key, workspaceEntries, serviceEntries, hostEnv);
        return Validator.assertConfigMutationResult({
            scope: "workspace",
            key,
            entry,
            removed,
        });
    }

    #requireSessionDelegate(): SessionConfigDelegate {
        if (this.#sessionDelegate === null) {
            throw new Error("Session configuration delegate is not wired on this ConfigService instance.");
        }
        return this.#sessionDelegate;
    }

    #sessionOverrideValue(key: SessionConfigKey, sessionState: SessionConfigSnapshot): string | null {
        switch (key) {
            case "PLURNK_MODEL":
                return sessionState.modelSelector;
            case "PLURNK_MODEL_CHILD":
                return sessionState.childSelector;
            case "PLURNK_PERSONA":
                return sessionState.persona;
            case "PLURNK_PROVIDERS_EFFORT":
                return sessionState.explicitEffort;
            case "PLURNK_SERVICE_PROPOSALS":
                return sessionState.proposalPolicy;
            case "PLURNK_SESSION_VISIBILITY":
                return sessionState.visibility;
        }
    }

    #sessionEntryView(
        key: SessionConfigKey,
        sessionState: SessionConfigSnapshot,
        workspaceEntries: ReadonlyMap<string, ServiceConfigOverride>,
        serviceEntries: ReadonlyMap<string, ServiceConfigOverride>,
        hostEnv: NodeJS.ProcessEnv,
    ): ConfigEntry | null {
        const wsBase = this.#workspaceEntryView(key, workspaceEntries, serviceEntries, hostEnv);
        const sessionVal = this.#sessionOverrideValue(key, sessionState);
        const editable = ConfigPolicy.checkEditable(key, "session", hostEnv).ok;

        if (sessionVal === null) {
            if (wsBase === null) return null;
            return { ...wsBase, editable };
        }

        const shadows: ConfigEntry["shadows"] | undefined =
            wsBase !== null && (wsBase.origin === "host" || wsBase.origin === "service" || wsBase.origin === "workspace")
                ? { origin: wsBase.origin, source: wsBase.source, value: wsBase.value }
                : undefined;

        return {
            key,
            value: OperatorConfig.redactValue(key, sessionVal, hostEnv),
            secret: false,
            origin: "session",
            source: "session",
            editable,
            ...(wsBase?.owner === undefined ? {} : { owner: wsBase.owner }),
            ...(shadows === undefined ? {} : { shadows }),
        };
    }

    async listSession(
        workspaceId: number,
        sessionId: number,
        rawQuery: Readonly<Record<string, unknown>> = {},
    ): Promise<ConfigListResult> {
        const checkedWsId = ClientInput.assertId("session.config.list", "workspaceId", workspaceId);
        const checkedSessId = ClientInput.assertId("session.config.list", "sessionId", sessionId);
        await this.assertWorkspaceExists(checkedWsId);
        const query = parseQuery(rawQuery);
        const hostEnv = this.hostEnv();
        const allowlist = ConfigPolicy.parseAllowlist(hostEnv);
        const delegate = this.#requireSessionDelegate();
        const [sessionState, workspaceEntries, serviceEntries] = await Promise.all([
            delegate.read(checkedWsId, checkedSessId),
            this.loadWorkspaceEntries(checkedWsId),
            this.loadServiceEntries(),
        ]);

        const term = query.query?.toLowerCase();
        const entries: ConfigEntry[] = [];
        for (const key of [...ConfigPolicy.SESSION_CONFIG_KEYS].toSorted()) {
            const entry = this.#sessionEntryView(key, sessionState, workspaceEntries, serviceEntries, hostEnv);
            if (entry === null) continue;
            if (query.origin !== undefined && entry.origin !== query.origin) continue;
            if (query.editableOnly === true && !entry.editable) continue;
            if (term !== undefined && !entry.key.toLowerCase().includes(term) && !(entry.summary ?? "").toLowerCase().includes(term)) {
                continue;
            }
            entries.push(entry);
        }

        return Validator.assertConfigListResult({
            scope: "session",
            entries,
            allowlist: [...allowlist],
        });
    }

    async setSession(
        workspaceId: number,
        sessionId: number,
        key: string,
        rawValue: unknown,
        options: { readonly secret?: boolean } = {},
    ): Promise<ConfigMutationResult> {
        const checkedWsId = ClientInput.assertId("session.config.set", "workspaceId", workspaceId);
        const checkedSessId = ClientInput.assertId("session.config.set", "sessionId", sessionId);
        await this.assertWorkspaceExists(checkedWsId);
        const hostEnv = this.hostEnv();
        if (options.secret === true) {
            ConfigPolicy.assertEditable(key, "session", hostEnv, { secret: true });
        }
        const sessionKey = ConfigPolicy.assertSessionEditable(key, hostEnv);
        const value = ConfigPolicy.validateValue(sessionKey, rawValue);
        const delegate = this.#requireSessionDelegate();

        switch (sessionKey) {
            case "PLURNK_MODEL":
                await delegate.setModel(checkedWsId, checkedSessId, value);
                break;
            case "PLURNK_MODEL_CHILD":
                await delegate.setChildModel(checkedWsId, checkedSessId, value);
                break;
            case "PLURNK_PERSONA":
                await delegate.setPersona(checkedWsId, checkedSessId, value);
                break;
            case "PLURNK_PROVIDERS_EFFORT":
                await delegate.setEffort(checkedWsId, checkedSessId, value);
                break;
            case "PLURNK_SERVICE_PROPOSALS":
                await delegate.setProposalPolicy(checkedWsId, checkedSessId, ConfigPolicy.validateProposalPolicy(value));
                break;
            case "PLURNK_SESSION_VISIBILITY":
                await delegate.setVisibility(checkedWsId, checkedSessId, ConfigPolicy.validateSessionVisibility(value));
                break;
        }

        const [sessionState, workspaceEntries, serviceEntries] = await Promise.all([
            delegate.read(checkedWsId, checkedSessId),
            this.loadWorkspaceEntries(checkedWsId),
            this.loadServiceEntries(),
        ]);
        const entry = this.#sessionEntryView(sessionKey, sessionState, workspaceEntries, serviceEntries, hostEnv);
        return Validator.assertConfigMutationResult({
            scope: "session",
            key: sessionKey,
            entry,
            removed: false,
        });
    }

    async unsetSession(workspaceId: number, sessionId: number, key: string): Promise<ConfigMutationResult> {
        const checkedWsId = ClientInput.assertId("session.config.unset", "workspaceId", workspaceId);
        const checkedSessId = ClientInput.assertId("session.config.unset", "sessionId", sessionId);
        await this.assertWorkspaceExists(checkedWsId);
        const hostEnv = this.hostEnv();
        const sessionKey = ConfigPolicy.assertSessionEditable(key, hostEnv);
        const delegate = this.#requireSessionDelegate();

        let removed = false;
        switch (sessionKey) {
            case "PLURNK_MODEL":
                removed = await delegate.unsetModel(checkedWsId, checkedSessId);
                break;
            case "PLURNK_MODEL_CHILD":
                removed = await delegate.unsetChildModel(checkedWsId, checkedSessId);
                break;
            case "PLURNK_PERSONA":
                removed = await delegate.unsetPersona(checkedWsId, checkedSessId);
                break;
            case "PLURNK_PROVIDERS_EFFORT":
                removed = await delegate.unsetEffort(checkedWsId, checkedSessId);
                break;
            case "PLURNK_SERVICE_PROPOSALS":
                removed = await delegate.unsetProposalPolicy(checkedWsId, checkedSessId);
                break;
            case "PLURNK_SESSION_VISIBILITY":
                removed = await delegate.unsetVisibility(checkedWsId, checkedSessId);
                break;
        }

        const [sessionState, workspaceEntries, serviceEntries] = await Promise.all([
            delegate.read(checkedWsId, checkedSessId),
            this.loadWorkspaceEntries(checkedWsId),
            this.loadServiceEntries(),
        ]);
        const entry = this.#sessionEntryView(sessionKey, sessionState, workspaceEntries, serviceEntries, hostEnv);
        return Validator.assertConfigMutationResult({
            scope: "session",
            key: sessionKey,
            entry,
            removed,
        });
    }

    // Validate and normalize an optional `config` map supplied to `workspace.create`,
    // partitioning encrypted secrets from SQLite `workspace_config` rows.
    async parseWorkspaceCreateConfig(raw: unknown): Promise<{
        readonly plain: ReadonlyMap<string, string>;
        readonly secrets: ReadonlyMap<string, string>;
    }> {
        const plain = new Map<string, string>();
        const secrets = new Map<string, string>();
        if (raw === undefined || raw === null) return { plain, secrets };
        if (!isRecord(raw)) {
            throw new OperationFailureError(Results.failure(
                "daemon:input",
                "config-invalid",
                400,
                "config must be an object mapping configuration keys to string values or { value, secret? } objects.",
                {},
                { field: "config", stage: "input-validation", retryable: false },
            ));
        }
        const hostEnv = this.hostEnv();
        for (const [key, rawEntry] of Object.entries(raw)) {
            let entryValue: unknown = rawEntry;
            let requestedSecret: boolean | undefined;
            if (isRecord(rawEntry)) {
                if (rawEntry.secret !== undefined && typeof rawEntry.secret !== "boolean") {
                    throw new OperationFailureError(Results.failure(
                        "daemon:config",
                        "config-value-invalid",
                        400,
                        `${key}.secret must be a boolean.`,
                        {},
                        { key, field: "secret", retryable: false },
                    ));
                }
                requestedSecret = rawEntry.secret;
                entryValue = rawEntry.value;
            }
            const { secret } = ConfigPolicy.assertEditable(key, "workspace", hostEnv, {
                ...(requestedSecret === undefined ? {} : { secret: requestedSecret }),
            });
            const validated = ConfigPolicy.validateValue(key, entryValue);
            await assertClientEndpointUrlAllowed(key, validated, hostEnv);
            if (secret) secrets.set(key, validated);
            else plain.set(key, validated);
        }
        return { plain, secrets };
    }

    actions(): readonly ModuleActionRegistration[] {
        const listInput: JsonSchema = { $ref: "https://schemas.plurnk.xyz/v0/ConfigListQuery.json" };
        const listOutput: JsonSchema = { $ref: "https://schemas.plurnk.xyz/v0/ConfigListResult.json" };
        const setInput: JsonSchema = {
            type: "object",
            additionalProperties: false,
            required: ["key", "value"],
            properties: {
                key: { type: "string", minLength: 1 },
                value: { type: "string" },
                secret: { type: "boolean" },
            },
        };
        const unsetInput: JsonSchema = {
            type: "object",
            additionalProperties: false,
            required: ["key"],
            properties: {
                key: { type: "string", minLength: 1 },
            },
        };
        const mutationOutput: JsonSchema = { $ref: "https://schemas.plurnk.xyz/v0/ConfigMutationResult.json" };
        return [
            {
                name: "service.config.list",
                scope: "daemon",
                residency: "none",
                inputSchema: listInput,
                outputSchema: listOutput,
                handler: (params) => this.listService(params),
            },
            {
                name: "service.config.set",
                scope: "daemon",
                residency: "none",
                inputSchema: setInput,
                outputSchema: mutationOutput,
                handler: (params) => {
                    const { key, value, secret } = assertConfigParams(params, true);
                    return this.setService(key, value, secret === undefined ? {} : { secret });
                },
            },
            {
                name: "service.config.unset",
                scope: "daemon",
                residency: "none",
                inputSchema: unsetInput,
                outputSchema: mutationOutput,
                handler: (params) => {
                    const { key } = assertConfigParams(params, false);
                    return this.unsetService(key);
                },
            },
            {
                name: "workspace.config.list",
                scope: "workspace",
                residency: "none",
                inputSchema: listInput,
                outputSchema: listOutput,
                handler: (params, context) => {
                    if (context.scope !== "workspace") throw new Error("workspace.config.list requires a workspace context.");
                    return this.listWorkspace(context.workspaceId, params);
                },
            },
            {
                name: "workspace.config.set",
                scope: "workspace",
                residency: "none",
                inputSchema: setInput,
                outputSchema: mutationOutput,
                handler: (params, context) => {
                    if (context.scope !== "workspace") throw new Error("workspace.config.set requires a workspace context.");
                    const { key, value, secret } = assertConfigParams(params, true);
                    return this.setWorkspace(context.workspaceId, key, value, secret === undefined ? {} : { secret });
                },
            },
            {
                name: "workspace.config.unset",
                scope: "workspace",
                residency: "none",
                inputSchema: unsetInput,
                outputSchema: mutationOutput,
                handler: (params, context) => {
                    if (context.scope !== "workspace") throw new Error("workspace.config.unset requires a workspace context.");
                    const { key } = assertConfigParams(params, false);
                    return this.unsetWorkspace(context.workspaceId, key);
                },
            },
            {
                name: "session.config.list",
                scope: "session",
                residency: "none",
                inputSchema: listInput,
                outputSchema: listOutput,
                handler: (params, context) => {
                    if (context.scope !== "session") throw new Error("session.config.list requires a session context.");
                    return this.listSession(context.workspaceId, context.sessionId, params);
                },
            },
            {
                name: "session.config.set",
                scope: "session",
                residency: "none",
                inputSchema: setInput,
                outputSchema: mutationOutput,
                handler: (params, context) => {
                    if (context.scope !== "session") throw new Error("session.config.set requires a session context.");
                    const { key, value, secret } = assertConfigParams(params, true);
                    return this.setSession(context.workspaceId, context.sessionId, key, value, secret === undefined ? {} : { secret });
                },
            },
            {
                name: "session.config.unset",
                scope: "session",
                residency: "none",
                inputSchema: unsetInput,
                outputSchema: mutationOutput,
                handler: (params, context) => {
                    if (context.scope !== "session") throw new Error("session.config.unset requires a session context.");
                    const { key } = assertConfigParams(params, false);
                    return this.unsetSession(context.workspaceId, context.sessionId, key);
                },
            },
        ];
    }
}
