import {
    Validator,
    type ModelCatalogEntry,
    type ModelCatalogPage,
    type ModelCatalogQuery,
    type ModelProviderInfo,
    type ModelProviderKeyInfo,
    type ModelProvidersResult,
    type ModelReadiness,
} from "@plurnk/plurnk-contracts";
import {
    listCatalogProviders,
    providerNameFromCatalogId,
    queryCatalog,
} from "@plurnk/plurnk-models";
import { catalogEfforts, configuredProviderInfo, providerCredentialSpecs, providerReadiness } from "@plurnk/plurnk-providers";
import { Knob } from "@plurnk/plurnk-meta";
import ExecEnv from "../schemes/exec-env.ts";

const compareText = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;

export const isolateServiceEndpointCredentials = (
    provider: string,
    alias: string | undefined,
    env: NodeJS.ProcessEnv,
    serviceOwnedKeys: ReadonlySet<string>,
    hostEnv: NodeJS.ProcessEnv = env,
): { readonly env: NodeJS.ProcessEnv; readonly serviceEndpointKey?: string } => {
    if (serviceOwnedKeys.size === 0) return { env };
    const specs = providerCredentialSpecs(provider, env);
    const providerPrefix = provider.replaceAll(/[^a-zA-Z0-9]/gu, "_").toUpperCase();
    const endpointCandidates = [
        alias === undefined ? undefined : `PLURNK_BASEURL_${alias}`,
        specs?.baseUrlKey,
        `PLURNK_PROVIDERS_PROVIDER_${providerPrefix}_BASE_URL`,
        ...(provider === "ollama" ? ["OLLAMA_BASE_URL", "OLLAMA_HOST"] : []),
    ];
    const serviceEndpointKey = endpointCandidates.find(
        (key): key is string =>
            key !== undefined && serviceOwnedKeys.has(key) && (env[key]?.trim().length ?? 0) > 0,
    );
    if (serviceEndpointKey === undefined) return { env };

    const isolated: NodeJS.ProcessEnv = { ...env };
    const knownCreds = new Set<string>([
        ...ExecEnv.providerCredentialNames(hostEnv),
        ...ExecEnv.providerCredentialNames(env),
        ...(specs?.credentialKeys ?? []),
        `PLURNK_PROVIDERS_PROVIDER_${providerPrefix}_API_KEY_FILE`,
    ]);
    for (const credKey of knownCreds) {
        if (!serviceOwnedKeys.has(credKey)) {
            delete isolated[credKey];
        }
    }
    return { env: isolated, serviceEndpointKey };
};

// {§session-model-selection} Core composes the SQLite Models.dev catalog with the
// provider owner's local readiness predicate. Enumeration is pure local work:
// it never probes, authenticates, selects, or invokes a model.
export const listModelCatalog = (
    input: ModelCatalogQuery,
    env: NodeJS.ProcessEnv = process.env,
    options?: {
        readonly serviceOwnedKeys?: ReadonlySet<string>;
        readonly hostEnv?: NodeJS.ProcessEnv;
        readonly toolCall?: boolean;
    },
): ModelCatalogPage => {
    const query = Validator.assertModelCatalogQuery(input);
    const requestedProvider = query.provider?.toLowerCase();
    const search = query.search?.trim().toLowerCase() ?? "";
    const availability = query.availability ?? "configured";
    const toolCall = options?.toolCall ?? true;
    const offset = query.offset ?? 0;
    const limit = query.limit ?? Knob.integer("PLURNK_SERVICE_MODEL_CATALOG_PAGE", 1);
    const readinessByProvider = new Map<string, ModelReadiness>();
    const availableProviders = new Set<string>();
    const queriedCatalogProviderIds: string[] = [];
    const serviceKeys = options?.serviceOwnedKeys ?? new Set<string>();
    const hostEnv = options?.hostEnv ?? env;

    for (const providerInfo of listCatalogProviders({ toolCall })) {
        const provider = providerNameFromCatalogId(providerInfo.id);
        const { env: effectiveEnv } = isolateServiceEndpointCredentials(
            provider,
            undefined,
            env,
            serviceKeys,
            hostEnv,
        );
        const resolved = providerReadiness(provider, effectiveEnv);
        if (resolved === null) {
            throw new Error(`Models.dev catalog provider '${providerInfo.id}' has no supported runtime adapter`);
        }
        readinessByProvider.set(provider, resolved);
        if (availability === "configured" && !resolved.ready) continue;
        availableProviders.add(provider);
        if (requestedProvider !== undefined && provider.toLowerCase() !== requestedProvider) continue;
        queriedCatalogProviderIds.push(providerInfo.id);
    }

    const { items: rows, total } = queryCatalog({
        providers: queriedCatalogProviderIds,
        toolCall,
        ...(search.length === 0 ? {} : { search }),
        ...(query.minInputPer1M === undefined ? {} : { minInputPer1M: query.minInputPer1M }),
        ...(query.maxInputPer1M === undefined ? {} : { maxInputPer1M: query.maxInputPer1M }),
        ...(query.sort === undefined ? {} : { sort: query.sort }),
        offset,
        limit,
    });
    const items: ModelCatalogEntry[] = rows.map(({ provider: providerInfo, id: model, info }) => {
        const provider = providerNameFromCatalogId(providerInfo.id);
        const readiness = readinessByProvider.get(provider);
        if (readiness === undefined) {
            throw new Error(`Models.dev catalog provider '${providerInfo.id}' has no readiness state`);
        }
        return {
            selector: `${provider}/${model}`,
            provider,
            providerName: providerInfo.name,
            model,
            modelName: info.name,
            limits: {
                contextTokens: info.contextWindow,
                ...(info.maxInputTokens === undefined ? {} : { inputTokens: info.maxInputTokens }),
                ...(info.maxOutputTokens === undefined ? {} : { outputTokens: info.maxOutputTokens }),
            },
            capabilities: {
                attachment: info.attachment,
                reasoning: info.reasoning,
                efforts: [...catalogEfforts(providerInfo, info, env)],
                toolCall: info.toolCall,
                ...(info.structuredOutput === undefined ? {} : { structuredOutput: info.structuredOutput }),
                ...(info.temperature === undefined ? {} : { temperature: info.temperature }),
                inputModalities: [...info.modalities.input],
                outputModalities: [...info.modalities.output],
            },
            ...(info.cost === undefined ? {} : { cost: { ...info.cost } }),
            readiness,
        };
    });

    const nextOffset = offset + items.length;
    return Validator.assertModelCatalogPage({
        items,
        offset,
        total,
        ...(nextOffset < total ? { nextOffset } : {}),
        ...(availableProviders.size > 0 ? { providers: [...availableProviders].toSorted(compareText) } : {}),
    });
};

const CUSTOM_PROVIDER_ADAPTER_KEY = /^PLURNK_PROVIDERS_PROVIDER_([A-Z0-9_]+)_ADAPTER$/u;

// {§session-model-selection} Project every supported catalog and custom provider alongside
// its local readiness, required credential keys, base URL key, and service-config editability.
export const listModelProviders = (
    env: NodeJS.ProcessEnv,
    inspectKey: (key: string) => ModelProviderKeyInfo,
): ModelProvidersResult => {
    const candidates = new Map<string, string>();
    for (const providerInfo of listCatalogProviders()) {
        const provider = providerNameFromCatalogId(providerInfo.id);
        candidates.set(provider, providerInfo.name);
    }
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined || value.trim().length === 0) continue;
        const match = CUSTOM_PROVIDER_ADAPTER_KEY.exec(key);
        if (match === null) continue;
        const customProvider = match[1].toLowerCase().replaceAll("_", "-");
        if (!candidates.has(customProvider) && configuredProviderInfo(customProvider, env) !== null) {
            candidates.set(customProvider, customProvider);
        }
    }
    const providers: ModelProviderInfo[] = [];
    for (const [provider, providerName] of [...candidates.entries()].toSorted(([left], [right]) => compareText(left, right))) {
        const specs = providerCredentialSpecs(provider, env);
        const baseUrlKey = specs?.baseUrlKey === undefined ? undefined : inspectKey(specs.baseUrlKey);
        let effectiveEnv = env;
        if (baseUrlKey?.configured === true && baseUrlKey.origin === "service") {
            const cloned: NodeJS.ProcessEnv = { ...env };
            for (const credKey of specs?.credentialKeys ?? []) {
                const info = inspectKey(credKey);
                if (info.origin !== "service") {
                    delete cloned[credKey];
                }
            }
            effectiveEnv = cloned;
        }
        const readiness = providerReadiness(provider, effectiveEnv);
        if (readiness === null) continue;
        const keyNames = new Set<string>(specs?.credentialKeys ?? []);
        for (const cause of readiness.causes) {
            if (cause.kind !== "credential") continue;
            for (const group of cause.alternatives) {
                for (const name of group) keyNames.add(name);
            }
        }
        const credentialKeys = [...keyNames].map((key) => inspectKey(key));
        providers.push({
            provider,
            providerName,
            ready: readiness.ready,
            readiness,
            credentialKeys,
            ...(baseUrlKey === undefined ? {} : { baseUrlKey }),
        });
    }
    return Validator.assertModelProvidersResult({ providers });
};
