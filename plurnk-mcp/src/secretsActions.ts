// {§mcp-secrets} {§functionality-adapter} Per-server secret validation, layered resolution, and action handlers.
import {
    Validator,
    type FunctionalityIdentity,
    type McpServerDefinition,
} from "@plurnk/plurnk-contracts";
import { SERVER_NAME } from "./config.ts";
import type SecretStore from "./secretStore.ts";
import { SECRET_KEY_NAME, isReservedPlurnkKey } from "./secretStore.ts";
import {
    actionError,
    assertActionKeys,
    objectOf,
    requiredString,
    type McpBinding,
} from "./attachment.ts";

export interface McpSecretsHost {
    assertOpen(): void;
    secretStore(): SecretStore;
    invokeList(identity: FunctionalityIdentity): Promise<{ readonly body: unknown }>;
    ensureOperatorDefinitions(workspaceId: number): Promise<void>;
    hasOperatorDefinitions(workspaceId: number): boolean;
    isOperatorDefinition(workspaceId: number, alias: string, definition: McpServerDefinition): boolean;
    refreshServiceAfterSecretChange(alias: string): Promise<void>;
    refreshWorkspaceAfterSecretChange(workspaceId: number, alias: string): Promise<void>;
}

export const assertValidAlias = (alias: string): void => {
    if (!SERVER_NAME.test(alias)) {
        throw actionError("alias-invalid", 400, `MCP server alias '${alias}' must match ${SERVER_NAME}.`, {
            server: alias,
            retryable: false,
        });
    }
};

export const assertSecretKeyName = (key: string): void => {
    if (!SECRET_KEY_NAME.test(key)) {
        throw actionError(
            "secret-key-invalid",
            400,
            `Secret key '${key}' must match ${SECRET_KEY_NAME}.`,
            { key, retryable: false },
        );
    }
    if (isReservedPlurnkKey(key)) {
        throw actionError(
            "secret-key-reserved",
            400,
            `Secret key '${key}' uses the reserved PLURNK_ prefix.`,
            { key, retryable: false },
        );
    }
};

export const readSecretsPatch = (params: Readonly<Record<string, unknown>>): Record<string, string> => {
    const raw = objectOf(params.secrets);
    if (raw === null) {
        throw actionError("parameters-invalid", 400, "'secrets' must be a non-empty object of string values.", {
            field: "secrets",
            retryable: false,
        });
    }
    const entries = Object.entries(raw);
    if (entries.length === 0) {
        throw actionError("parameters-invalid", 400, "'secrets' must contain at least one key.", {
            field: "secrets",
            retryable: false,
        });
    }
    const patch: Record<string, string> = {};
    for (const [key, value] of entries) {
        assertSecretKeyName(key);
        if (typeof value !== "string") {
            throw actionError("parameters-invalid", 400, `Secret value for '${key}' must be a string.`, {
                field: "secrets",
                key,
                retryable: false,
            });
        }
        patch[key] = value;
    }
    return patch;
};

export const readUnsetKeys = (params: Readonly<Record<string, unknown>>): readonly string[] | undefined => {
    if (params.keys === undefined) return undefined;
    if (!Array.isArray(params.keys)) {
        throw actionError("parameters-invalid", 400, "'keys' must be an array of secret key names.", {
            field: "keys",
            retryable: false,
        });
    }
    const out: string[] = [];
    for (const item of params.keys) {
        if (typeof item !== "string" || item.length === 0) {
            throw actionError("parameters-invalid", 400, "'keys' entries must be non-empty strings.", {
                field: "keys",
                retryable: false,
            });
        }
        assertSecretKeyName(item);
        out.push(item);
    }
    return out;
};

export const readAdmissionSecrets = (preparation: unknown): Readonly<Record<string, string>> | undefined => {
    const rec = objectOf(preparation);
    if (rec === null) return undefined;
    const secretsRec = objectOf(rec.secrets);
    if (secretsRec === null) return undefined;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(secretsRec)) {
        if (typeof value === "string") out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : undefined;
};

export const serviceSecretsList = async (
    host: McpSecretsHost,
    params: Readonly<Record<string, unknown>>,
): Promise<object> => {
    host.assertOpen();
    assertActionKeys(params, ["alias"]);
    const alias = params.alias === undefined ? undefined : requiredString(params, "alias");
    if (alias !== undefined) assertValidAlias(alias);
    const stored = await host.secretStore().listByServer("service");
    const byServer: Record<string, readonly string[]> = {};
    for (const name of Object.keys(stored).toSorted()) {
        const keys = Object.keys(stored[name].secrets).toSorted();
        if (keys.length > 0) byServer[name] = keys;
    }
    if (alias !== undefined) {
        return { alias, keys: byServer[alias] ?? [], byServer };
    }
    return { byServer };
};

export const serviceSecretsSet = async (
    host: McpSecretsHost,
    params: Readonly<Record<string, unknown>>,
): Promise<object> => {
    host.assertOpen();
    assertActionKeys(params, ["alias", "secrets"]);
    const alias = requiredString(params, "alias");
    assertValidAlias(alias);
    const patch = readSecretsPatch(params);
    const listed = await host.invokeList({ scope: "service" });
    const entry = Validator.assertFunctionalityListResult(listed.body).definitions.find((item) => item.alias === alias);
    if (entry === undefined) {
        throw actionError("server-unknown", 404, `MCP server '${alias}' is not configured in service scope.`, {
            server: alias,
            retryable: false,
        });
    }
    const keys = await host.secretStore().set("service", alias, patch, null);
    await host.refreshServiceAfterSecretChange(alias);
    return { alias, keys };
};

export const serviceSecretsUnset = async (
    host: McpSecretsHost,
    params: Readonly<Record<string, unknown>>,
): Promise<object> => {
    host.assertOpen();
    assertActionKeys(params, ["alias", "keys"]);
    const alias = requiredString(params, "alias");
    assertValidAlias(alias);
    const targetKeys = readUnsetKeys(params);
    const keys = await host.secretStore().unset("service", alias, targetKeys);
    await host.refreshServiceAfterSecretChange(alias);
    return { alias, keys };
};

export const workspaceSecretsList = async (
    host: McpSecretsHost,
    workspaceId: number,
    params: Readonly<Record<string, unknown>>,
): Promise<object> => {
    host.assertOpen();
    assertActionKeys(params, ["alias"]);
    const alias = params.alias === undefined ? undefined : requiredString(params, "alias");
    if (alias !== undefined) assertValidAlias(alias);
    const [workspaceStored, serviceStored, listed] = await Promise.all([
        host.secretStore().listByServer(workspaceId),
        host.secretStore().listByServer("service"),
        host.invokeList({ workspaceId, scope: "workspace" }),
    ]);
    const definitions = Validator.assertFunctionalityListResult(listed.body).definitions;
    if (definitions.some((d) => d.origin === "host") && !host.hasOperatorDefinitions(workspaceId)) {
        await host.ensureOperatorDefinitions(workspaceId);
    }
    const effectiveByAlias = new Map(definitions.map((d) => [d.alias, d] as const));
    const allAliases = new Set<string>([
        ...Object.keys(workspaceStored),
        ...definitions.map((d) => d.alias),
    ]);
    const byServer: Record<string, { readonly keys: readonly string[]; readonly inheritedKeys: readonly string[] }> = {};
    for (const name of [...allAliases].toSorted()) {
        const wsKeys = Object.keys(workspaceStored[name]?.secrets ?? {}).toSorted();
        const def = effectiveByAlias.get(name);
        const inheritsService = def !== undefined && (
            def.origin === "service"
            || (def.origin === "host" && host.isOperatorDefinition(workspaceId, name, Validator.assertMcpServerDefinition(def.definition)))
        );
        const inheritedKeys = inheritsService
            ? Object.keys(serviceStored[name]?.secrets ?? {}).toSorted()
            : [];
        if (wsKeys.length > 0 || inheritedKeys.length > 0) {
            byServer[name] = { keys: wsKeys, inheritedKeys };
        }
    }
    if (alias !== undefined) {
        return {
            alias,
            keys: byServer[alias]?.keys ?? [],
            inheritedKeys: byServer[alias]?.inheritedKeys ?? [],
            byServer,
        };
    }
    return { byServer };
};

export const workspaceSecretsSet = async (
    host: McpSecretsHost,
    workspaceId: number,
    params: Readonly<Record<string, unknown>>,
): Promise<object> => {
    host.assertOpen();
    assertActionKeys(params, ["alias", "secrets"]);
    const alias = requiredString(params, "alias");
    assertValidAlias(alias);
    const patch = readSecretsPatch(params);
    const listed = await host.invokeList({ workspaceId, scope: "workspace" });
    const entry = Validator.assertFunctionalityListResult(listed.body).definitions.find((item) => item.alias === alias);
    if (entry === undefined) {
        throw actionError("server-unknown", 404, `MCP server '${alias}' is not configured in workspace ${workspaceId}.`, {
            server: alias,
            retryable: false,
        });
    }
    const definition = Validator.assertMcpServerDefinition(entry.definition);
    if (entry.origin === "host" && !host.hasOperatorDefinitions(workspaceId)) {
        await host.ensureOperatorDefinitions(workspaceId);
    }
    const projectDefinition = entry.origin === "host" && !host.isOperatorDefinition(workspaceId, alias, definition)
        ? definition
        : null;
    const keys = await host.secretStore().set(workspaceId, alias, patch, projectDefinition);
    await host.refreshWorkspaceAfterSecretChange(workspaceId, alias);
    return { alias, keys };
};

export const workspaceSecretsUnset = async (
    host: McpSecretsHost,
    workspaceId: number,
    params: Readonly<Record<string, unknown>>,
): Promise<object> => {
    host.assertOpen();
    assertActionKeys(params, ["alias", "keys"]);
    const alias = requiredString(params, "alias");
    assertValidAlias(alias);
    const targetKeys = readUnsetKeys(params);
    const keys = await host.secretStore().unset(workspaceId, alias, targetKeys);
    await host.refreshWorkspaceAfterSecretChange(workspaceId, alias);
    return { alias, keys };
};

export const resolveServerSecrets = async (
    host: Pick<McpSecretsHost, "secretStore" | "hasOperatorDefinitions" | "ensureOperatorDefinitions" | "isOperatorDefinition">,
    workspaceId: number,
    binding: McpBinding,
    stagedWorkspaceSecrets?: Readonly<Record<string, string>>,
): Promise<Readonly<Record<string, string>>> => {
    const { alias, definition } = binding;
    if (binding.origin === "host" && !host.hasOperatorDefinitions(workspaceId)) {
        await host.ensureOperatorDefinitions(workspaceId);
    }
    const operatorScoped = binding.origin !== undefined
        ? binding.origin === "host" && host.isOperatorDefinition(workspaceId, alias, definition)
        : host.isOperatorDefinition(workspaceId, alias, definition);
    const serviceScoped = binding.origin === "service";
    const serviceSecrets = operatorScoped || serviceScoped
        ? await host.secretStore().loadForDefinition("service", alias, definition)
        : {};
    const workspaceSecrets = await host.secretStore().loadForDefinition(workspaceId, alias, definition);
    return stagedWorkspaceSecrets === undefined
        ? { ...serviceSecrets, ...workspaceSecrets }
        : { ...serviceSecrets, ...workspaceSecrets, ...stagedWorkspaceSecrets };
};
