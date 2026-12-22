// Provider instantiation + active model-route resolution. Alias parsing (the
// PLURNK_MODEL_<alias>=<provider>/<model> cascade + PLURNK_BASEURL_<alias>
// overrides) lives in @plurnk/plurnk-aliases; this module resolves the active
// alias-or-route selector to a Provider.
//
// {§provider-configuration} Models.dev catalog → PLURNK provider declaration
// → local protocol adapter → first-party (@plurnk/*) provider extension discovery. Generic
// provider facts belong to models.dev or operator config; PLURNK owns only the
// stable Provider contract and product-specific local behavior.

import { lookupProvider } from "@plurnk/plurnk-models";
import { isRecord } from "@plurnk/plurnk-contracts";
import type { ProviderExtension, Provider } from "./types.ts";
import { catalogProviderFromEnv, providerFromModelAdapter } from "./catalogProvider.ts";
import { discover, type DiscoverOptions, type Discovery } from "./discover.ts";
import { candidatesOfSpec, resolveActiveRoute } from "@plurnk/plurnk-aliases";
import { scopeEnvToAlias, contextWindowFromEnv } from "./env.ts";
import { ollamaProviderFromEnv } from "./ollama.ts";
import { compatibleProviderFromEnv } from "./compatibleProvider.ts";
import { configuredProviderInfo, isCompatibleAdapter } from "./modelAdapters.ts";
import { withProviderDefaults } from "./defaults.ts";
import Meta, {
    type ExtensionAttribution,
    type ExtensionAttributionContext,
} from "@plurnk/plurnk-meta";

// A provider extension: an object or a callable that constructs model transports by name.
const isProviderExtension = (value: unknown): value is ProviderExtension =>
    (typeof value === "object" || typeof value === "function") && value !== null
    && "model" in value && typeof value.model === "function";

// Two injectable seams, both defaulting to production behavior and never passed
// by real callers: the module importer (tests exercise the bespoke path without
// a real package on disk) and the discovery scan (tests inject a fixed map).
type ImportModule = (specifier: string) => Promise<unknown>;
const importModule: ImportModule = (specifier) => Meta.importPackage(specifier);
type DiscoveryInput = Omit<Discovery, "packageAttributions"> & {
    packageAttributions?: Discovery["packageAttributions"];
};
type DiscoverFn = (options?: DiscoverOptions) => Promise<DiscoveryInput>;

// The node_modules scan is filesystem work that never changes within a process,
// so it runs once and the result is memoized. A long-lived daemon pays one scan
// at first bespoke instantiation; every later run reuses it.
let discoveredCache: { key: string; value: DiscoveryInput } | null = null;
const providerPackages = async (
    discoverFn: DiscoverFn,
    env: NodeJS.ProcessEnv,
): Promise<DiscoveryInput> => {
    if (discoverFn !== discover) {
        return await discoverFn({ env });
    }
    const extensionsRaw = env.PLURNK_SERVICE_EXTENSIONS;
    const key = extensionsRaw === undefined ? "" : extensionsRaw;
    if (discoveredCache === null || discoveredCache.key !== key) {
        discoveredCache = { key, value: await discoverFn({ env }) };
    }
    return discoveredCache.value;
};

// Catalog and explicit declarations are authoritative. Discovery is the
// extensibility seam for a provider extension that neither source describes.
export const instantiateProvider = async (
    name: string,
    env: NodeJS.ProcessEnv,
    model: string,
    importImpl: ImportModule = importModule,
    discoverFn: DiscoverFn = discover,
    baseUrl?: string, // per-alias endpoint override (PLURNK_BASEURL_<alias>); threaded to both tiers
    alias?: string, // the alias this instantiation serves — scopes PLURNK_PROVIDERS_<KNOB>_<alias> overrides
): Promise<Provider> => {
    env = withProviderDefaults(env);
    // Per-alias knob scoping overlays _<alias>-suffixed knobs onto their bare
    // names before any resolver reads them.
    if (alias !== undefined) env = scopeEnvToAlias(env, alias);
    const catalog = catalogProviderFromEnv(name, env, model, baseUrl);
    if (catalog !== null) return catalog;
    if (name === "ollama") return ollamaProviderFromEnv(env, model, baseUrl === undefined ? undefined : { baseUrl });
    const customAdapter = lookupProvider(name) === null ? configuredProviderInfo(name, env)?.adapter : undefined;
    if (name === "openai" || (customAdapter !== undefined && isCompatibleAdapter(customAdapter))) {
        return compatibleProviderFromEnv(env, model, baseUrl, name);
    }
    const { registry, packageAttributions = new Map() } = await providerPackages(discoverFn, env);
    const specifier = registry.get(name);
    if (specifier === undefined) {
        throw new Error(`unknown provider "${name}": absent from models.dev, operator declarations, local adapters, and installed provider extensions`);
    }
    let mod: unknown;
    try {
        mod = await importImpl(specifier);
    } catch (cause) {
        throw new Error(`provider "${name}" resolves to ${specifier}, but importing it failed`, { cause });
    }
    const providerExtension = isRecord(mod) ? mod.default : undefined;
    if (!isProviderExtension(providerExtension)) {
        throw new Error(`${specifier} default export is not a provider extension (missing model)`);
    }
    if (baseUrl !== undefined) {
        throw new Error(`${specifier}: PLURNK_BASEURL_${alias ?? "<alias>"} cannot reconfigure an installed provider extension; declare the provider through PLURNK_PROVIDERS_PROVIDER_* instead`);
    }
    const contextWindow = contextWindowFromEnv(env, name);
    if (contextWindow === null) {
        throw new Error(`${specifier}: PLURNK_PROVIDERS_CONTEXT_WINDOW must be set because Models.dev has no metadata for provider "${name}"`);
    }
    const declared = packageAttributions.get(specifier) ?? [];
    const attributions = (context: ExtensionAttributionContext): ExtensionAttribution => Meta.composeAttributions(
        declared,
        Meta.runtimeAttribution(providerExtension, context, specifier),
    );
    return providerFromModelAdapter({
        name,
        env,
        model,
        providerModel: providerExtension.model(model),
        contextWindow,
        attributions,
    });
};

// Test-only: drop the memoized discovery so a fresh scan/injection runs next.
export const resetDiscoveryCache = (): void => { discoveredCache = null; };

// Boot convenience: resolve the active selector and instantiate its exact route.
export const loadActiveProvider = async (
    env: NodeJS.ProcessEnv = process.env,
    importImpl: ImportModule = importModule,
    discoverFn: DiscoverFn = discover,
): Promise<Provider> => {
    const route = resolveActiveRoute(env);
    if (route === null) {
        throw new Error("no active provider: set PLURNK_MODEL to a declared alias or provider/model route");
    }
    const primary = candidatesOfSpec(route)[0];
    return instantiateProvider(
        primary.provider,
        env,
        primary.model,
        importImpl,
        discoverFn,
        primary.baseUrl,
        primary.alias,
    );
};
