import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
    isProviderCredentialName,
    lookupProvider,
    parseRoutedModelId,
    providerCatalogSnapshot,
    providerCredentialEnvNames,
    resolveModel,
    type ModelApiShape,
    type ProviderInfo,
} from "@plurnk/plurnk-models";
import type { ProviderSpec } from "@plurnk/plurnk-aliases";
import { errnoCode, Validator, type ModelReadiness, type ModelReadinessCause } from "@plurnk/plurnk-contracts";
import { providerCostNormalizer } from "./accounting.ts";
import { costOverrideFromEnv, providerEgressPolicyFromEnv, scopeEnvToAlias } from "./env.ts";
import { providerSetting, providerEnvPrefix as envPrefix } from "./provider-env.ts";
import type {
    CacheAffinity,
    NativeRequestControls,
    PromptCacheStyle,
} from "./ModelProvider.ts";
import type { ProviderModel, ProviderCostNormalizer } from "./types.ts";

export type ProviderModelAdapter = {
    readonly endpoint?: string;
    readonly providerModel?: ProviderModel;
    readonly normalizeCost?: ProviderCostNormalizer;
    readonly compatible?: {
        readonly url: string;
        readonly headers: Readonly<Record<string, string>>;
    };
    readonly cacheAffinity?: CacheAffinity;
    readonly promptCacheBreakpoints?: PromptCacheStyle;
    readonly additiveReasoningProvider?: "anthropic" | "bedrock";
    // {§provider-request-authority} — the global controls this adapter documents.
    readonly requestControls?: NativeRequestControls;
    readonly catalog: ProviderInfo | null;
};

// The release generator admits only adapters implemented by this package, plus the
// built-in `llama-server` local/self-hosted declaration adapter (#1596).
const supportedAdapters = new Set<string>([
    ...Object.values(providerCatalogSnapshot()).map(({ adapter }) => adapter),
    "llama-server",
]);

export const isCompatibleAdapter = (adapter: string): boolean =>
    adapter === "openai-compatible" || adapter === "llama-server";

// {§provider-request-authority}: an OpenRouter route's application attribution is its provider's declaration,
// handed to the adapter, which owns the headers.
const openRouterAttributionHeaders = (provider: string, env: NodeJS.ProcessEnv): Record<string, string> => {
    const [urlKey, rawUrl] = providerSetting(provider, env, "APP_URL");
    const url = rawUrl?.trim();
    if (url === undefined || url === "") return {};
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch (cause) {
        throw new Error(`${provider} provider: ${urlKey} must be an absolute HTTP(S) URL.`, { cause });
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`${provider} provider: ${urlKey} must be an absolute HTTP(S) URL.`);
    }
    const name = providerSetting(provider, env, "APP_NAME")[1]?.trim();
    return {
        "HTTP-Referer": parsed.href,
        ...(name === undefined || name === "" ? {} : { "X-OpenRouter-Title": name }),
    };
};

export const API_KEY_FILE_MAX_BYTES = 65_536;

const PROVIDER_DECLARATION_KEY_PATTERN =
    /^PLURNK_PROVIDERS_PROVIDER_([A-Z0-9_]+)_(?:API_KEY_(?:ENV|FILE)|ADAPTER|BASE_URL)$/u;

const keyDeclarationError = (key: string, message: string): Error & { readonly key: string } =>
    Object.assign(new Error(message), { key });

// {§model-fact-resolution} — one credential declaration holds exactly one
// name. An ordered fallback list would paper over an operator/catalog naming
// mismatch; that mismatch belongs at its owning boundary instead.
const singleCredentialName = (provider: string, value: string, keyName = `PLURNK_PROVIDERS_PROVIDER_${envPrefix(provider)}_API_KEY_ENV`): string => {
    const name = value.trim();
    if (name.length === 0) throw keyDeclarationError(keyName, `${provider} provider: API_KEY_ENV must name one environment variable.`);
    if (name.includes(",")) {
        throw keyDeclarationError(
            keyName,
            `${provider} provider: API_KEY_ENV holds one exact name, never an ordered fallback; reconcile the operator environment with the Models.dev contract instead.`,
        );
    }
    return name;
};

type ConfiguredCredentialSource =
    | { readonly kind: "none" }
    | { readonly kind: "env"; readonly envKey: string; readonly varName: string }
    | { readonly kind: "file"; readonly fileKey: string; readonly filePath: string };

const configuredCredentialSource = (
    provider: string,
    env: NodeJS.ProcessEnv,
): ConfiguredCredentialSource => {
    const prefix = `PLURNK_PROVIDERS_PROVIDER_${envPrefix(provider)}`;
    const envKey = `${prefix}_API_KEY_ENV`;
    const fileKey = `${prefix}_API_KEY_FILE`;
    const rawEnv = env[envKey];
    const rawFile = env[fileKey];
    const hasEnv = rawEnv !== undefined && rawEnv.length > 0;
    const hasFile = rawFile !== undefined && rawFile.length > 0;
    if (hasEnv && hasFile) {
        throw keyDeclarationError(
            fileKey,
            `${provider} provider: ${envKey} and ${fileKey} are mutually exclusive; declare one credential source.`,
        );
    }
    if (hasEnv) {
        return { kind: "env", envKey, varName: singleCredentialName(provider, rawEnv, envKey) };
    }
    if (hasFile) {
        const filePath = rawFile.trim();
        if (filePath.length === 0 || !isAbsolute(filePath)) {
            throw keyDeclarationError(fileKey, `${provider} provider: ${fileKey} must be an absolute file path.`);
        }
        return { kind: "file", fileKey, filePath };
    }
    return { kind: "none" };
};

const inspectApiKeyFile = (
    provider: string,
    fileKey: string,
    filePath: string,
): { readonly ok: true; readonly secret: string } | { readonly ok: false; readonly message: string } => {
    let st;
    try {
        st = statSync(filePath);
    } catch (cause) {
        const code = errnoCode(cause);
        return {
            ok: false,
            message: code === "ENOENT"
                ? `${provider} provider: ${fileKey} file does not exist.`
                : `${provider} provider: ${fileKey} file is not readable (${code ?? "EIO"}).`,
        };
    }
    if (!st.isFile()) {
        throw keyDeclarationError(fileKey, `${provider} provider: ${fileKey} must reference a regular file.`);
    }
    if (st.size > API_KEY_FILE_MAX_BYTES) {
        throw keyDeclarationError(fileKey, `${provider} provider: ${fileKey} exceeds the ${API_KEY_FILE_MAX_BYTES}-byte limit.`);
    }
    let bytes: Buffer;
    try {
        bytes = readFileSync(filePath);
    } catch (cause) {
        return {
            ok: false,
            message: `${provider} provider: ${fileKey} file is not readable (${errnoCode(cause) ?? "EIO"}).`,
        };
    }
    if (bytes.byteLength > API_KEY_FILE_MAX_BYTES) {
        throw keyDeclarationError(fileKey, `${provider} provider: ${fileKey} exceeds the ${API_KEY_FILE_MAX_BYTES}-byte limit.`);
    }
    let decoded: string;
    try {
        decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        throw keyDeclarationError(fileKey, `${provider} provider: ${fileKey} must be valid UTF-8 text.`);
    }
    if (decoded.includes("\0")) {
        throw keyDeclarationError(fileKey, `${provider} provider: ${fileKey} must not contain NUL bytes.`);
    }
    const secret = decoded.replace(/\r?\n$/u, "");
    if (secret.length === 0) {
        return { ok: false, message: `${provider} provider: ${fileKey} must be non-empty.` };
    }
    return { ok: true, secret };
};

const requireApiKeyFile = (provider: string, fileKey: string, filePath: string): string => {
    const inspected = inspectApiKeyFile(provider, fileKey, filePath);
    if (!inspected.ok) throw keyDeclarationError(fileKey, inspected.message);
    return inspected.secret;
};

const isSet = (env: NodeJS.ProcessEnv, name: string): boolean => {
    const value = env[name];
    return value !== undefined && value.length > 0;
};

const nonEmptyEnv = (value: string | undefined): string | undefined =>
    value !== undefined && value.length > 0 ? value : undefined;

const canUseCredentialFileCompanion = (varName: string): boolean =>
    !varName.endsWith("_FILE") && varName !== "GOOGLE_APPLICATION_CREDENTIALS";

type CredentialVarInspection =
    | { readonly status: "present"; readonly keyUsed: string; readonly secret: string }
    | { readonly status: "missing"; readonly missingKey: string }
    | { readonly status: "invalid_file"; readonly fileKey: string; readonly message: string };

const inspectCredentialVar = (
    provider: string,
    env: NodeJS.ProcessEnv,
    varName: string,
): CredentialVarInspection => {
    const hasDirect = isSet(env, varName);
    const fileKey = canUseCredentialFileCompanion(varName) ? `${varName}_FILE` : undefined;
    const hasFile = fileKey !== undefined && isSet(env, fileKey);
    if (hasDirect && hasFile) {
        throw keyDeclarationError(
            fileKey,
            `${provider} provider: ${varName} and ${fileKey} are mutually exclusive; declare one credential source.`,
        );
    }
    if (hasDirect) {
        return { status: "present", keyUsed: varName, secret: env[varName]! };
    }
    if (hasFile) {
        const filePath = env[fileKey]!.trim();
        if (filePath.length === 0 || !isAbsolute(filePath)) {
            throw keyDeclarationError(fileKey, `${provider} provider: ${fileKey} must be an absolute file path.`);
        }
        const inspected = inspectApiKeyFile(provider, fileKey, filePath);
        if (!inspected.ok) {
            return { status: "invalid_file", fileKey, message: inspected.message };
        }
        return { status: "present", keyUsed: fileKey, secret: inspected.secret };
    }
    return { status: "missing", missingKey: varName };
};

const requireCredentialVar = (provider: string, env: NodeJS.ProcessEnv, varName: string): string | undefined => {
    const inspected = inspectCredentialVar(provider, env, varName);
    if (inspected.status === "present") return inspected.secret;
    if (inspected.status === "invalid_file") {
        throw keyDeclarationError(inspected.fileKey, inspected.message);
    }
    return undefined;
};

// {§model-fact-resolution} Offline validation of all configured provider credential-source and egress declarations.
export const validateProviderDeclarationsFromEnv = (env: NodeJS.ProcessEnv): void => {
    providerEgressPolicyFromEnv(env, "providers");
    const seen = new Set<string>();
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined || value.length === 0) continue;
        const match = PROVIDER_DECLARATION_KEY_PATTERN.exec(key);
        if (match === null) continue;
        const prefix = match[1];
        if (seen.has(prefix)) continue;
        seen.add(prefix);
        const provider = prefix.toLowerCase().replaceAll("_", "-");
        const source = configuredCredentialSource(provider, env);
        if (source.kind === "file") {
            requireApiKeyFile(provider, source.fileKey, source.filePath);
        } else if (source.kind === "env") {
            requireCredentialVar(provider, env, source.varName);
        } else {
            requireCredentialVar(provider, env, `${prefix}_API_KEY`);
        }
    }
    for (const credName of providerCredentialEnvNames()) {
        if (!canUseCredentialFileCompanion(credName)) continue;
        if (isSet(env, `${credName}_FILE`)) {
            requireCredentialVar("providers", env, credName);
        }
    }
};

export const configuredProviderInfo = (
    provider: string,
    env: NodeJS.ProcessEnv,
): ProviderInfo | null => {
    const prefix = envPrefix(provider);
    const propPrefix = `PLURNK_PROVIDERS_PROVIDER_${prefix}`;
    const explicitAdapter = env[`${propPrefix}_ADAPTER`];
    const api = env[`${propPrefix}_BASE_URL`];
    const hasExplicitAdapter = explicitAdapter !== undefined && explicitAdapter.length > 0;
    const hasBaseUrl = api !== undefined && api.length > 0;
    if (!hasExplicitAdapter && (!hasBaseUrl || lookupProvider(provider) !== null)) {
        return null;
    }
    const adapter = hasExplicitAdapter ? explicitAdapter : "openai-compatible";
    const source = configuredCredentialSource(provider, env);
    let keyNames: readonly string[] = [];
    if (source.kind === "env") {
        keyNames = [source.varName];
    } else if (source.kind === "file") {
        keyNames = [source.fileKey];
    } else if (lookupProvider(provider) === null) {
        const defaultKeyName = `${prefix}_API_KEY`;
        if (
            adapter !== "amazon-bedrock"
            && adapter !== "google-vertex"
            && (!isCompatibleAdapter(adapter)
                || isSet(env, defaultKeyName)
                || isSet(env, `${defaultKeyName}_FILE`))
        ) {
            keyNames = [defaultKeyName];
        }
    }
    const explicitShape = env[`${propPrefix}_SHAPE`]?.trim();
    let shape: ModelApiShape | undefined;
    if (explicitShape !== undefined && explicitShape.length > 0) {
        if (explicitShape !== "responses" && explicitShape !== "completions") {
            throw keyDeclarationError(
                `${propPrefix}_SHAPE`,
                `${provider} provider: ${propPrefix}_SHAPE must be "responses" or "completions".`,
            );
        }
        shape = explicitShape;
    }
    return {
        id: provider,
        name: provider,
        adapter,
        env: [...keyNames],
        ...(hasBaseUrl ? { api } : {}),
        ...(shape === undefined ? {} : { shape }),
    };
};

const configuredKeyNames = (
    provider: string,
    env: NodeJS.ProcessEnv,
    catalog: ProviderInfo,
): readonly string[] => {
    const source = configuredCredentialSource(provider, env);
    if (source.kind === "env") return [source.varName];
    if (source.kind === "file") return [source.fileKey];
    return catalog.env;
};

const credentialCandidates = (
    provider: string,
    env: NodeJS.ProcessEnv,
    catalog: ProviderInfo,
): readonly string[] => {
    const source = configuredCredentialSource(provider, env);
    if (source.kind === "env") return [source.varName];
    if (source.kind === "file") return [source.fileKey];
    const credentials = catalog.env.filter(isProviderCredentialName);
    return credentials.length > 0 ? credentials : catalog.env;
};

const activeCredentialKeyName = (env: NodeJS.ProcessEnv, varName: string): string =>
    canUseCredentialFileCompanion(varName) && !isSet(env, varName) && isSet(env, `${varName}_FILE`)
        ? `${varName}_FILE`
        : varName;

const configuredBaseUrl = (
    provider: string,
    env: NodeJS.ProcessEnv,
    catalog: ProviderInfo,
    override?: string,
): string | undefined => {
    const prefix = envPrefix(provider);
    return nonEmptyEnv(override)
        ?? nonEmptyEnv(env[`PLURNK_PROVIDERS_PROVIDER_${prefix}_BASE_URL`])
        ?? nonEmptyEnv(env[`${prefix}_BASE_URL`])
        ?? (provider === "google" ? nonEmptyEnv(env.GOOGLE_GEMINI_BASE_URL) : undefined)
        ?? catalog.api;
};

const templateEnvironmentNames = (value: string | undefined): readonly string[] => value === undefined
    ? []
    : [...new Set([...value.matchAll(/\$\{([A-Z0-9_]+)\}/g)].map((match) => match[1]))];

// A list the readiness contract requires to name at least one item: built, never claimed.
const nonEmpty = <T>(items: readonly T[], subject: string): [T, ...T[]] => {
    if (items.length === 0) throw new TypeError(`A model readiness cause names no ${subject}.`);
    const [first, ...rest] = items;
    return [first, ...rest];
};

const missingCause = (
    kind: ModelReadinessCause["kind"],
    alternatives: readonly (readonly string[])[],
): ModelReadinessCause => ({
    kind,
    alternatives: nonEmpty(alternatives.map((alternative) => nonEmpty(alternative, "variable in an alternative")), "alternative"),
});

const bedrockReadinessCauses = (
    provider: string,
    env: NodeJS.ProcessEnv,
    hasExplicitBaseUrl: boolean,
): ModelReadinessCause[] => {
    const source = configuredCredentialSource(provider, env);
    const region = isSet(env, "AWS_REGION") || isSet(env, "AWS_DEFAULT_REGION");
    if (source.kind === "file") {
        const inspected = inspectApiKeyFile(provider, source.fileKey, source.filePath);
        if (!inspected.ok) return [missingCause("credential", [[source.fileKey]])];
        return hasExplicitBaseUrl || region
            ? []
            : [missingCause("configuration", [["AWS_REGION"], ["AWS_DEFAULT_REGION"]])];
    }
    if (source.kind === "env") {
        const inspected = inspectCredentialVar(provider, env, source.varName);
        if (inspected.status === "invalid_file") return [missingCause("credential", [[inspected.fileKey]])];
        if (inspected.status !== "present") return [missingCause("credential", [[source.varName]])];
        return hasExplicitBaseUrl || region
            ? []
            : [missingCause("configuration", [["AWS_REGION"], ["AWS_DEFAULT_REGION"]])];
    }
    const bearer = inspectCredentialVar(provider, env, "AWS_BEARER_TOKEN_BEDROCK");
    if (bearer.status === "invalid_file") return [missingCause("credential", [[bearer.fileKey]])];
    const accessKey = inspectCredentialVar(provider, env, "AWS_ACCESS_KEY_ID");
    if (accessKey.status === "invalid_file") return [missingCause("credential", [[accessKey.fileKey]])];
    const secretKey = inspectCredentialVar(provider, env, "AWS_SECRET_ACCESS_KEY");
    if (secretKey.status === "invalid_file") return [missingCause("credential", [[secretKey.fileKey]])];
    if (bearer.status === "present") {
        return hasExplicitBaseUrl || region
            ? []
            : [missingCause("configuration", [["AWS_REGION"], ["AWS_DEFAULT_REGION"]])];
    }
    if (accessKey.status === "present" && secretKey.status === "present") {
        return region
            ? []
            : [missingCause("configuration", [["AWS_REGION"], ["AWS_DEFAULT_REGION"]])];
    }
    return [missingCause("credential", hasExplicitBaseUrl
        ? [
            ["AWS_BEARER_TOKEN_BEDROCK"],
            ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"],
            ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION"],
        ]
        : [
            ["AWS_BEARER_TOKEN_BEDROCK", "AWS_REGION"],
            ["AWS_BEARER_TOKEN_BEDROCK", "AWS_DEFAULT_REGION"],
            ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"],
            ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION"],
        ])];
};

const vertexReadinessCauses = (
    provider: string,
    env: NodeJS.ProcessEnv,
): ModelReadinessCause[] => {
    const source = configuredCredentialSource(provider, env);
    if (source.kind === "file") {
        const inspected = inspectApiKeyFile(provider, source.fileKey, source.filePath);
        return inspected.ok ? [] : [missingCause("credential", [[source.fileKey]])];
    }
    if (source.kind === "env") {
        const inspected = inspectCredentialVar(provider, env, source.varName);
        if (inspected.status === "invalid_file") return [missingCause("credential", [[inspected.fileKey]])];
        return inspected.status === "present" ? [] : [missingCause("credential", [[source.varName]])];
    }
    const cloudKey = inspectCredentialVar(provider, env, "GOOGLE_CLOUD_API_KEY");
    if (cloudKey.status === "invalid_file") return [missingCause("credential", [[cloudKey.fileKey]])];
    if (cloudKey.status === "present") return [];
    const adc = isSet(env, "GOOGLE_APPLICATION_CREDENTIALS");
    const project = isSet(env, "GOOGLE_VERTEX_PROJECT") || isSet(env, "GOOGLE_CLOUD_PROJECT") || isSet(env, "GCLOUD_PROJECT");
    const location = isSet(env, "GOOGLE_VERTEX_LOCATION") || isSet(env, "GOOGLE_CLOUD_LOCATION");
    if (adc) {
        const causes: ModelReadinessCause[] = [];
        if (!project) {
            causes.push(missingCause("configuration", [["GOOGLE_VERTEX_PROJECT"], ["GOOGLE_CLOUD_PROJECT"], ["GCLOUD_PROJECT"]]));
        }
        if (!location) {
            causes.push(missingCause("configuration", [["GOOGLE_VERTEX_LOCATION"], ["GOOGLE_CLOUD_LOCATION"]]));
        }
        return causes;
    }
    return [missingCause("credential", [
        ["GOOGLE_CLOUD_API_KEY"],
        ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_VERTEX_PROJECT", "GOOGLE_VERTEX_LOCATION"],
        ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"],
    ])];
};

export const providerCredentialSpecs = (
    provider: string,
    env: NodeJS.ProcessEnv = process.env,
): { readonly credentialKeys: readonly string[]; readonly baseUrlKey: string } | null => {
    const catalog = lookupProvider(provider) ?? configuredProviderInfo(provider, env);
    if (catalog === null || !supportedAdapters.has(catalog.adapter)) return null;
    const prefix = envPrefix(provider);
    const baseUrlKey = provider === "openai" && env.PLURNK_PROVIDERS_PROVIDER_OPENAI_BASE_URL === undefined
        ? "OPENAI_BASE_URL"
        : provider === "google"
            && !isSet(env, "PLURNK_PROVIDERS_PROVIDER_GOOGLE_BASE_URL")
            && !isSet(env, "GOOGLE_BASE_URL")
            && isSet(env, "GOOGLE_GEMINI_BASE_URL")
            ? "GOOGLE_GEMINI_BASE_URL"
            : `PLURNK_PROVIDERS_PROVIDER_${prefix}_BASE_URL`;
    const source = configuredCredentialSource(provider, env);
    if (source.kind === "file") {
        return { credentialKeys: [source.fileKey], baseUrlKey };
    }
    if (catalog.adapter === "amazon-bedrock") {
        return {
            credentialKeys: source.kind === "env"
                ? [activeCredentialKeyName(env, source.varName), "AWS_REGION"]
                : [
                    activeCredentialKeyName(env, "AWS_BEARER_TOKEN_BEDROCK"),
                    activeCredentialKeyName(env, "AWS_ACCESS_KEY_ID"),
                    activeCredentialKeyName(env, "AWS_SECRET_ACCESS_KEY"),
                    "AWS_REGION",
                ],
            baseUrlKey,
        };
    }
    if (catalog.adapter === "google-vertex") {
        return {
            credentialKeys: source.kind === "env"
                ? [activeCredentialKeyName(env, source.varName)]
                : [
                    activeCredentialKeyName(env, "GOOGLE_CLOUD_API_KEY"),
                    "GOOGLE_APPLICATION_CREDENTIALS",
                    "GOOGLE_VERTEX_PROJECT",
                    "GOOGLE_VERTEX_LOCATION",
                ],
            baseUrlKey,
        };
    }
    const candidates = credentialCandidates(provider, env, catalog);
    return {
        credentialKeys: [...new Set(candidates.map((name) => activeCredentialKeyName(env, name)))],
        baseUrlKey,
    };
};

// Local evidence only: this shares the exact environment and endpoint rules
// used by createProviderModel, but never probes a provider or exposes secret bytes.
export const providerReadiness = (
    provider: string,
    env: NodeJS.ProcessEnv,
    baseUrlOverride?: string,
): ModelReadiness | null => {
    const catalog = lookupProvider(provider) ?? configuredProviderInfo(provider, env);
    if (catalog === null) return null;
    if (!supportedAdapters.has(catalog.adapter)) return null;
    const rawUrl = configuredBaseUrl(provider, env, catalog, baseUrlOverride);
    const missingCoordinates = templateEnvironmentNames(rawUrl).filter((name) => !isSet(env, name));
    const causes: ModelReadinessCause[] = missingCoordinates.length === 0
        ? []
        : [missingCause("configuration", [missingCoordinates])];

    if (catalog.adapter === "amazon-bedrock") {
        causes.push(...bedrockReadinessCauses(provider, env, rawUrl !== undefined));
    } else if (catalog.adapter === "google-vertex") {
        causes.push(...vertexReadinessCauses(provider, env));
    } else {
        const source = configuredCredentialSource(provider, env);
        if (source.kind === "file") {
            const inspected = inspectApiKeyFile(provider, source.fileKey, source.filePath);
            if (!inspected.ok) {
                causes.push(missingCause("credential", [[source.fileKey]]));
            }
        } else {
            const candidates = credentialCandidates(provider, env, catalog);
            const credentialRequired = !isCompatibleAdapter(catalog.adapter) || candidates.length > 0;
            if (credentialRequired && candidates.length === 0) {
                causes.push(missingCause("configuration", [[
                    `PLURNK_PROVIDERS_PROVIDER_${envPrefix(provider)}_API_KEY_ENV`,
                ]]));
            } else if (credentialRequired) {
                let satisfied = false;
                let invalidFileKey: string | undefined;
                for (const name of candidates) {
                    const inspected = inspectCredentialVar(provider, env, name);
                    if (inspected.status === "present") {
                        satisfied = true;
                    } else if (inspected.status === "invalid_file" && invalidFileKey === undefined) {
                        invalidFileKey = inspected.fileKey;
                    }
                }
                if (!satisfied) {
                    causes.push(missingCause(
                        "credential",
                        invalidFileKey !== undefined ? [[invalidFileKey]] : candidates.map((name) => [name]),
                    ));
                }
            }
        }
        if (isCompatibleAdapter(catalog.adapter) && rawUrl === undefined) {
            const prefix = envPrefix(provider);
            causes.push(missingCause("configuration", [
                [`PLURNK_PROVIDERS_PROVIDER_${prefix}_BASE_URL`],
                [`${prefix}_BASE_URL`],
            ]));
        }
    }
    return Validator.assertModelReadiness({ ready: causes.length === 0, causes });
};

export const formatModelReadinessCauses = (readiness: ModelReadiness): string =>
    readiness.causes
        .map(({ alternatives }) => alternatives.map((group) => group.join(" and ")).join(" or "))
        .join("; ");

export const routeReadiness = (
    route: ProviderSpec,
    env: NodeJS.ProcessEnv = process.env,
): ModelReadiness | null => {
    if ((route.provider === "openai" || route.provider === "ollama") && resolveModel(route.provider, route.model) === null) {
        return null;
    }
    const scoped = route.alias === undefined ? env : scopeEnvToAlias(env, route.alias);
    return providerReadiness(route.provider, scoped, route.baseUrl);
};

const assertProviderReady = (
    provider: string,
    env: NodeJS.ProcessEnv,
    baseUrlOverride?: string,
): void => {
    const source = configuredCredentialSource(provider, env);
    if (source.kind === "file") {
        requireApiKeyFile(provider, source.fileKey, source.filePath);
    } else if (source.kind === "env") {
        requireCredentialVar(provider, env, source.varName);
    } else {
        const catalog = lookupProvider(provider) ?? configuredProviderInfo(provider, env);
        if (catalog !== null) {
            for (const name of credentialCandidates(provider, env, catalog)) {
                requireCredentialVar(provider, env, name);
            }
        }
    }
    const readiness = providerReadiness(provider, env, baseUrlOverride);
    if (readiness === null || readiness.ready) return;
    throw new Error(`${provider} provider: ${formatModelReadinessCauses(readiness)} must be set`);
};

const expandEnv = (value: string, env: NodeJS.ProcessEnv, provider: string): string =>
    value.replaceAll(/\$\{([A-Z0-9_]+)\}/g, (_match, name: string) => {
        const replacement = env[name];
        if (replacement === undefined || replacement.length === 0) {
            throw new Error(`${provider} provider: ${name} must be set to resolve the Models.dev API URL`);
        }
        return replacement;
    });

const baseUrl = (
    provider: string,
    env: NodeJS.ProcessEnv,
    catalog: ProviderInfo,
    override?: string,
): string | undefined => {
    // {§model-fact-resolution} — distinct sources, one precedence: the PLURNK
    // knob, then the provider-native convention (OPENAI_BASE_URL etc.), then
    // the catalog. This is not an alias fallback: each source is a different
    // owner, and the catalog remains the last authority.
    const value = configuredBaseUrl(provider, env, catalog, override);
    return value === undefined ? undefined : expandEnv(value, env, provider).replace(/\/+$/, "");
};

const requireApiKey = (
    provider: string,
    env: NodeJS.ProcessEnv,
    catalog: ProviderInfo,
): string => {
    const source = configuredCredentialSource(provider, env);
    if (source.kind === "file") {
        return requireApiKeyFile(provider, source.fileKey, source.filePath);
    }
    // {§model-fact-resolution} — a catalog `env` list mixes credentials with
    // non-secret coordinates; the credential is the credential-named one.
    const candidates = credentialCandidates(provider, env, catalog);
    let resolvedKey: string | undefined;
    for (const name of candidates) {
        const secret = requireCredentialVar(provider, env, name);
        if (secret !== undefined && resolvedKey === undefined) {
            resolvedKey = secret;
        }
    }
    if (resolvedKey === undefined) throw new Error(`${provider} provider: ${candidates.join(" or ")} must be set`);
    return resolvedKey;
};

const normalizeCompatibleChatUrl = (raw: string): string => {
    const base = raw.replace(/\/+$/, "");
    if (base.endsWith("/chat/completions")) return base;
    try {
        const parsed = new URL(base);
        if (parsed.pathname === "" || parsed.pathname === "/") {
            return `${base}/v1/chat/completions`;
        }
    } catch {
        return `${base.replace(/\/v1$/, "")}/v1/chat/completions`;
    }
    return `${base}/chat/completions`;
};

export const resolveCompatibleEndpoint = (
    provider: string,
    env: NodeJS.ProcessEnv,
    baseUrlOverride?: string,
): {
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly adapter?: string;
} => {
    if (provider === "openai" && configuredProviderInfo("openai", env) === null) {
        const rawUrl =
            baseUrlOverride
            ?? env.PLURNK_PROVIDERS_PROVIDER_OPENAI_BASE_URL
            ?? env.OPENAI_BASE_URL
            ?? env.OPENAI_API_BASE;
        if (rawUrl === undefined || rawUrl.length === 0) {
            throw new Error("openai provider: OPENAI_BASE_URL or OPENAI_API_BASE must be set");
        }
        const expanded = expandEnv(rawUrl, env, "openai");
        const source = configuredCredentialSource("openai", env);
        let apiKey: string | undefined;
        if (source.kind === "file") {
            apiKey = requireApiKeyFile("openai", source.fileKey, source.filePath);
        } else if (source.kind === "env") {
            apiKey = requireCredentialVar("openai", env, source.varName);
            if (apiKey === undefined || apiKey.length === 0) {
                throw new Error(`openai provider: ${source.varName} must be set`);
            }
        } else {
            apiKey = requireCredentialVar("openai", env, "OPENAI_API_KEY");
        }
        return {
            url: normalizeCompatibleChatUrl(expanded),
            headers: apiKey === undefined || apiKey.length === 0 ? {} : { Authorization: `Bearer ${apiKey}` },
        };
    }

    const resolved = resolveAdapterProvider(provider, env, baseUrlOverride);
    if (resolved === null || resolved.url === undefined) {
        const prefix = envPrefix(provider);
        throw new Error(
            `${provider} provider: PLURNK_PROVIDERS_PROVIDER_${prefix}_BASE_URL or ${prefix}_BASE_URL must be set`,
        );
    }
    const keyNames = configuredKeyNames(provider, env, resolved.catalog);
    const apiKey = keyNames.length === 0 ? undefined : requireApiKey(provider, env, resolved.catalog);
    return {
        url: normalizeCompatibleChatUrl(resolved.url),
        headers: apiKey === undefined || apiKey.length === 0 ? {} : { Authorization: `Bearer ${apiKey}` },
        adapter: resolved.catalog.adapter,
    };
};

const resolveAdapterProvider = (
    provider: string,
    env: NodeJS.ProcessEnv,
    baseUrlOverride?: string,
): { catalog: ProviderInfo; url: string | undefined } | null => {
    const catalog = lookupProvider(provider) ?? configuredProviderInfo(provider, env);
    if (catalog === null) return null;
    if (!supportedAdapters.has(catalog.adapter)) {
        throw new Error(`${provider} provider: unsupported provider adapter ${catalog.adapter}`);
    }
    assertProviderReady(provider, env, baseUrlOverride);
    return { catalog, url: baseUrl(provider, env, catalog, baseUrlOverride) };
};

const providerCacheAffinity = (
    provider: string,
    catalog: ProviderInfo,
    isCustomProvider: boolean,
): CacheAffinity | undefined => {
    switch (provider) {
        case "openai":
        case "deepinfra":
        case "xai":
        case "moonshotai":
        case "moonshotai-cn":
        case "kimi-code-plan-global":
        case "kimi-code-plan-cn":
            return { target: "body", name: "prompt_cache_key" };
        case "openrouter":
            return { target: "header", name: "x-session-id" };
        case "cloudflare-workers-ai":
        case "fireworks-ai":
            return { target: "header", name: "x-session-affinity" };
        default:
            break;
    }
    if (!isCustomProvider) return undefined;
    switch (catalog.adapter) {
        case "openai":
        case "deepinfra":
        case "xai":
            return { target: "body", name: "prompt_cache_key" };
        case "openrouter":
            return { target: "header", name: "x-session-id" };
        default:
            return undefined;
    }
};

const bedrockClaudePromptCaching = (model: string): boolean => {
    const normalized = model.toLowerCase().replaceAll(/[\s_.:]+/gu, "-");
    if (!normalized.includes("claude")) return false;
    return normalized.includes("claude-3-5-haiku")
        || normalized.includes("claude-3-7-sonnet")
        || normalized.includes("sonnet-4")
        || normalized.includes("opus-4")
        || normalized.includes("haiku-4")
        || normalized.includes("fable-5")
        || normalized.includes("opus-5")
        || normalized.includes("sonnet-5")
        || normalized.includes("haiku-5");
};

const minimaxAnthropicPromptCaching = (provider: string): boolean =>
    provider === "minimax"
    || provider === "minimax-cn"
    || provider === "minimax-coding-plan"
    || provider === "minimax-cn-coding-plan";

const openAIExplicitPromptCaching = (
    provider: string,
    model: string,
    catalog: ProviderInfo,
    isCustomProvider: boolean,
): boolean => {
    const trimmed = model.trim();
    const tildePrefix = /^(~+)/u.exec(trimmed)?.[1] ?? "";
    const baseModel = parseRoutedModelId(trimmed).baseId;
    const lookupKey = tildePrefix.length > 0 ? `${tildePrefix}${baseModel}` : baseModel;
    let bareModel: string | undefined;
    if (provider === "openai" || (isCustomProvider && catalog.adapter === "openai")) {
        bareModel = baseModel;
    } else if (provider === "openrouter" || (isCustomProvider && catalog.adapter === "openrouter")) {
        if (baseModel.startsWith("openai/")) bareModel = baseModel.slice("openai/".length);
    }
    if (bareModel === undefined) return false;
    const normalized = bareModel.toLowerCase();
    if (normalized.includes("-decisions")
        || normalized.includes("-realtime")
        || normalized.includes("-audio")
        || normalized.includes("-image")) {
        return false;
    }
    const resolved =
        resolveModel(provider, lookupKey)
        ?? resolveModel(provider, baseModel)
        ?? (isCustomProvider && catalog.adapter === "openai" ? resolveModel("openai", baseModel) : null);
    if ((resolved?.info.cost?.cacheWritePer1M ?? 0) > 0) return true;
    if (normalized.startsWith("gpt-daybreak-")) return true;
    const match = /^gpt-(\d+)(?:\.(\d+))?(?:$|-)/u.exec(normalized);
    if (match === null) return false;
    const major = Number(match[1]);
    const minor = match[2] === undefined ? 0 : Number(match[2]);
    return major > 5 || (major === 5 && minor >= 6);
};

const providerPromptCacheBreakpoints = (
    provider: string,
    model: string,
    catalog: ProviderInfo,
    isCustomProvider: boolean,
): PromptCacheStyle | undefined => {
    if (provider === "anthropic"
        || minimaxAnthropicPromptCaching(provider)
        || (isCustomProvider && catalog.adapter === "anthropic")
        || ((provider === "openrouter" || (isCustomProvider && catalog.adapter === "openrouter"))
            && (model.startsWith("anthropic/") || model.startsWith("~anthropic/")))
        || ((provider === "amazon-bedrock" || (isCustomProvider && catalog.adapter === "amazon-bedrock"))
            && bedrockClaudePromptCaching(model))) {
        return "ephemeral";
    }
    if (openAIExplicitPromptCaching(provider, model, catalog, isCustomProvider)) {
        return "openai-explicit";
    }
    return undefined;
};

const normalizeGoogleBaseUrl = (raw: string): string => {
    const trimmed = raw.replace(/\/+$/, "");
    try {
        const parsed = new URL(trimmed);
        if (parsed.pathname === "" || parsed.pathname === "/") {
            return `${trimmed}/v1beta`;
        }
    } catch {
        // preserve non-URL test stub verbatim
    }
    return trimmed;
};

export const createProviderModel = (
    provider: string,
    model: string,
    env: NodeJS.ProcessEnv,
    baseUrlOverride?: string,
    modelShape?: ModelApiShape,
): ProviderModelAdapter | null => {
    const resolved = resolveAdapterProvider(provider, env, baseUrlOverride);
    if (resolved === null) return null;
    const { catalog, url } = resolved;
    const isCustomProvider = lookupProvider(provider) === null || configuredProviderInfo(provider, env) !== null;
    const cacheAffinity = providerCacheAffinity(provider, catalog, isCustomProvider);
    const promptCacheBreakpoints = providerPromptCacheBreakpoints(provider, model, catalog, isCustomProvider);
    const endpoint = catalog.adapter === "google" && url !== undefined
        ? normalizeGoogleBaseUrl(url)
        : url;
    const resolvedShape =
        modelShape
        ?? resolveModel(provider, parseRoutedModelId(model).baseId)?.info.shape
        ?? resolveModel(provider, model)?.info.shape
        ?? catalog.shape;
    return {
        ...modelFromAdapter(provider, model, { ...env }, catalog, url, resolvedShape),
        ...(promptCacheBreakpoints === undefined ? {} : { promptCacheBreakpoints }),
        ...(cacheAffinity === undefined ? {} : { cacheAffinity }),
        endpoint,
    };
};

const ZERO_COST = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

const openAICompletionsModel = (
    id: string,
    options: {
        provider: string;
        baseUrl: string;
        apiKey?: string;
        headers?: Readonly<Record<string, string>>;
        includeTopK?: boolean;
        maxTokensField?: "max_tokens" | "max_completion_tokens";
    },
): ProviderModel => ({
    id,
    name: id,
    api: "openai-completions",
    provider: options.provider,
    baseUrl: options.baseUrl.replace(/\/+$/, ""),
    reasoning: true,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 128_000,
    maxTokens: 16_384,
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    ...(options.includeTopK === undefined ? {} : { includeTopK: options.includeTopK }),
    compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        maxTokensField: options.maxTokensField ?? "max_tokens",
        supportsReasoningEffort: true,
        supportsUsageInStreaming: options.provider !== "mistral",
        supportsFinishReason: true,
        thinkingFormat: "openai",
    },
});

const OPENAI_COMPLETIONS_ADAPTERS: Readonly<Record<string, {
    readonly defaultBaseUrl: string;
    readonly serviceTier: boolean;
    readonly logprobs: boolean;
    readonly includeTopK?: boolean;
}>> = {
    openai: { defaultBaseUrl: "https://api.openai.com/v1", serviceTier: true, logprobs: true },
    groq: { defaultBaseUrl: "https://api.groq.com/openai/v1", serviceTier: true, logprobs: false },
    cerebras: { defaultBaseUrl: "https://api.cerebras.ai/v1", serviceTier: true, logprobs: false },
    mistral: { defaultBaseUrl: "https://api.mistral.ai/v1", serviceTier: false, logprobs: false },
    togetherai: { defaultBaseUrl: "https://api.together.xyz/v1", serviceTier: false, logprobs: false },
    deepinfra: { defaultBaseUrl: "https://api.deepinfra.com/v1/openai", serviceTier: false, logprobs: false },
    openrouter: { defaultBaseUrl: "https://openrouter.ai/api/v1", serviceTier: false, logprobs: false, includeTopK: true },
};

const modelFromAdapter = (
    provider: string,
    model: string,
    env: NodeJS.ProcessEnv,
    catalog: ProviderInfo,
    url: string | undefined,
    shape?: ModelApiShape,
): ProviderModelAdapter => {
    const hasCostOverride = costOverrideFromEnv(env, provider) !== null;
    const normalizeCost = providerCostNormalizer(catalog.adapter, { hasCostOverride });
    const attributionHeaders = catalog.adapter === "openrouter"
        ? openRouterAttributionHeaders(provider, env)
        : undefined;
    if ((catalog.adapter === "openai" || catalog.adapter === "openai-compatible") && shape === "responses") {
        const responsesUrl = url ?? (catalog.adapter === "openai" ? "https://api.openai.com/v1" : undefined);
        if (responsesUrl === undefined) {
            throw new Error(`${provider} provider: Models.dev supplies no API URL and no base URL was configured`);
        }
        const keyNames = configuredKeyNames(provider, env, catalog);
        const apiKey = catalog.adapter === "openai-compatible" && keyNames.length === 0
            ? undefined
            : requireApiKey(provider, env, catalog);
        return {
            providerModel: {
                id: model,
                name: model,
                api: "openai-responses",
                provider: "openai",
                baseUrl: responsesUrl.replace(/\/+$/, ""),
                reasoning: true,
                input: ["text", "image"],
                cost: ZERO_COST,
                contextWindow: 128_000,
                maxTokens: 16_384,
                ...(apiKey === undefined ? {} : { apiKey }),
                includeTopK: false,
            },
            ...(normalizeCost === undefined ? {} : { normalizeCost }),
            requestControls: { namespace: "openai", serviceTier: true, logprobs: true },
            catalog,
        };
    }
    const completionsSpec = OPENAI_COMPLETIONS_ADAPTERS[catalog.adapter];
    if (completionsSpec !== undefined) {
        return {
            providerModel: openAICompletionsModel(model, {
                provider: catalog.adapter,
                baseUrl: url ?? completionsSpec.defaultBaseUrl,
                apiKey: requireApiKey(provider, env, catalog),
                ...(attributionHeaders && Object.keys(attributionHeaders).length > 0 ? { headers: attributionHeaders } : {}),
                includeTopK: completionsSpec.includeTopK ?? false,
                maxTokensField: catalog.adapter === "openai" ? "max_completion_tokens" : "max_tokens",
            }),
            ...(normalizeCost === undefined ? {} : { normalizeCost }),
            requestControls: {
                namespace: catalog.adapter,
                serviceTier: completionsSpec.serviceTier,
                logprobs: completionsSpec.logprobs,
            },
            catalog,
        };
    }

    switch (catalog.adapter) {
        case "xai":
            return {
                providerModel: {
                    id: model,
                    name: model,
                    api: "openai-responses",
                    provider: "xai",
                    baseUrl: (url ?? "https://api.x.ai/v1").replace(/\/+$/, ""),
                    reasoning: true,
                    input: ["text", "image"],
                    cost: ZERO_COST,
                    contextWindow: 128_000,
                    maxTokens: 16_384,
                    apiKey: requireApiKey(provider, env, catalog),
                    includeTopK: false,
                    xaiPreferResponses: true,
                },
                requestControls: { namespace: "xai", serviceTier: true, logprobs: false },
                catalog,
            };
        case "google":
            return {
                providerModel: {
                    id: model,
                    name: model,
                    api: "google-generative-ai",
                    provider: "google",
                    baseUrl: normalizeGoogleBaseUrl(url ?? "https://generativelanguage.googleapis.com/v1beta"),
                    reasoning: true,
                    input: ["text", "image"],
                    cost: ZERO_COST,
                    contextWindow: 128_000,
                    maxTokens: 16_384,
                    apiKey: requireApiKey(provider, env, catalog),
                },
                requestControls: { namespace: "google", serviceTier: true, logprobs: false },
                catalog,
            };
        case "google-vertex": {
            const source = configuredCredentialSource(provider, env);
            const apiKey = source.kind !== "none"
                ? requireApiKey(provider, env, catalog)
                : requireCredentialVar(provider, env, "GOOGLE_CLOUD_API_KEY");
            return {
                providerModel: {
                    id: model,
                    name: model,
                    api: "google-vertex",
                    provider: "google-vertex",
                    baseUrl: (url ?? "https://{location}-aiplatform.googleapis.com").replace(/\/+$/, ""),
                    reasoning: true,
                    input: ["text", "image"],
                    cost: ZERO_COST,
                    contextWindow: 128_000,
                    maxTokens: 16_384,
                    ...(apiKey === undefined ? {} : { apiKey }),
                    env: { ...env },
                },
                requestControls: { namespace: "google", serviceTier: true, logprobs: false },
                catalog,
            };
        }
        case "anthropic":
            return {
                providerModel: {
                    id: model,
                    name: model,
                    api: "anthropic-messages",
                    provider: "anthropic",
                    baseUrl: (url ?? "https://api.anthropic.com").replace(/\/+$/, "").replace(/\/v1$/, ""),
                    reasoning: true,
                    input: ["text", "image"],
                    cost: ZERO_COST,
                    contextWindow: 200_000,
                    maxTokens: 16_384,
                    apiKey: requireApiKey(provider, env, catalog),
                },
                additiveReasoningProvider: "anthropic",
                requestControls: { namespace: "anthropic", serviceTier: true, logprobs: false },
                catalog,
            };
        case "amazon-bedrock": {
            const region = env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "us-east-1";
            const source = configuredCredentialSource(provider, env);
            const bearerToken = source.kind !== "none"
                ? requireApiKey(provider, env, catalog)
                : requireCredentialVar(provider, env, "AWS_BEARER_TOKEN_BEDROCK");
            const accessKeyId = requireCredentialVar(provider, env, "AWS_ACCESS_KEY_ID");
            const secretAccessKey = requireCredentialVar(provider, env, "AWS_SECRET_ACCESS_KEY");
            const sessionToken = requireCredentialVar(provider, env, "AWS_SESSION_TOKEN");
            const resolvedBedrockEnv: NodeJS.ProcessEnv = {
                ...env,
                ...(accessKeyId === undefined ? {} : { AWS_ACCESS_KEY_ID: accessKeyId }),
                ...(secretAccessKey === undefined ? {} : { AWS_SECRET_ACCESS_KEY: secretAccessKey }),
                ...(sessionToken === undefined ? {} : { AWS_SESSION_TOKEN: sessionToken }),
            };
            return {
                providerModel: {
                    id: model,
                    name: model,
                    api: "bedrock-converse-stream",
                    provider: "amazon-bedrock",
                    baseUrl: (url ?? `https://bedrock-runtime.${region}.amazonaws.com`).replace(/\/+$/, ""),
                    reasoning: true,
                    input: ["text", "image"],
                    cost: ZERO_COST,
                    contextWindow: 200_000,
                    maxTokens: 16_384,
                    ...(bearerToken ? { apiKey: bearerToken } : {}),
                    env: resolvedBedrockEnv,
                },
                ...(model.includes("anthropic")
                    ? { additiveReasoningProvider: "bedrock" as const }
                    : {}),
                requestControls: { namespace: "bedrock", serviceTier: true, logprobs: false },
                catalog,
            };
        }
        case "llama-server":
        case "openai-compatible": {
            if (url === undefined) throw new Error(`${provider} provider: Models.dev supplies no API URL and no base URL was configured`);
            const keyNames = configuredKeyNames(provider, env, catalog);
            const key = keyNames.length === 0 ? undefined : requireApiKey(provider, env, catalog);
            return {
                compatible: {
                    url: lookupProvider(provider) === null ? normalizeCompatibleChatUrl(url) : `${url}/chat/completions`,
                    headers: key === undefined
                        ? {}
                        : { Authorization: `Bearer ${key}` },
                },
                ...(normalizeCost === undefined ? {} : { normalizeCost }),
                catalog,
            };
        }
        default:
            throw new Error(`${provider} provider: unsupported provider adapter ${catalog.adapter}`);
    }
};
