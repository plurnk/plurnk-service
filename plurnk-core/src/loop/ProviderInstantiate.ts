// Dynamic provider instantiation. Lives in plurnk-service (the consumer)
// because Node's `import()` resolves package specifiers relative to the
// calling module's location; this is the package that actually has the
// `@plurnk/plurnk-providers-*` siblings installed in its node_modules.
//
// The pure selector helpers live in
// @plurnk/plurnk-providers as framework-grade env parsing.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Meta from "@plurnk/plurnk-meta";
import { candidatesOfSpec, discover as discoverProviders, InferenceAdmission, instantiateProvider as instantiateFrameworkProvider, parseEffort, PROVIDERS_KNOBS, resolveActiveRoute, scopeEnvToAlias, UnsupportedEffortError } from "@plurnk/plurnk-providers";
import type { Provider, ProviderSpec, Effort } from "@plurnk/plurnk-providers";

const INSTALLED_DISCOVERY_CWD = dirname(
    Meta.nearestNodeModules(dirname(fileURLToPath(import.meta.url))) ?? resolve(process.cwd(), "node_modules"),
);

export default class ProviderInstantiate {
    static #generation = 0;

    static advanceGeneration(generation?: number): number {
        const next = InferenceAdmission.advanceGeneration(generation);
        if (next > ProviderInstantiate.#generation) {
            ProviderInstantiate.#generation = next;
            // Clear dynamically constructed provider handles so credential/config rotations take
            // effect immediately on the next turn while preserving test-injected registrations.
            ProviderInstantiate.#instances.clear();
        }
        return next;
    }
    // One provider per complete route+tuning projection for the process lifetime: a provider is
    // stateless per the contract, so one instance serves every loop without re-probing the backend
    // or repeating its construction warnings. Cache identity includes every provider-owned knob
    // because operator tuning can change while a process remains alive.
    static #instances = new Map<string, Promise<Provider>>();
    static #registeredInstances = new Map<string, Provider>();
    // {§provider-instantiation} — provider handle → the alias name that produced it,
    // so the service scopes its own
    // per-alias packet-policy knobs by the provider it's building a packet
    // for. Service-owned metadata about handles WE created; never a provider-contract field.
    // `null` is meaningful: this handle was constructed for an alias-free exact
    // route and therefore uses global tuning. An absent entry is a foreign or
    // hand-built handle for which the boot route remains the compatibility
    // source of configuration scope.
    static #configurationByProvider = new WeakMap<Provider, { alias: string | null; provider?: string }>();

    // The alias name a provider was built under, or undefined for an exact
    // route, a test Mock, or another hand-built handle.
    static aliasOf(provider: Provider): string | undefined {
        return ProviderInstantiate.#configurationByProvider.get(provider)?.alias ?? undefined;
    }

    static providerIdOf(provider: Provider): string | undefined {
        return ProviderInstantiate.#configurationByProvider.get(provider)?.provider;
    }

    static configurationAliasOf(
        provider: Provider,
        env: NodeJS.ProcessEnv = process.env,
    ): string | undefined {
        const registered = ProviderInstantiate.#configurationByProvider.get(provider)?.alias;
        if (registered !== undefined) return registered ?? undefined;
        return resolveActiveRoute(env)?.alias;
    }

    static hasConfigurationScope(
        provider: Provider,
        env: NodeJS.ProcessEnv = process.env,
    ): boolean {
        return ProviderInstantiate.#configurationByProvider.has(provider)
            || resolveActiveRoute(env) !== null;
    }

    // {§provider-instantiation} — identify a hand-built provider's
    // configuration scope. null is an exact route using
    // global tuning; a string is an alias-scoped route.
    static registerConfigurationScope(provider: Provider, alias: string | null): void {
        ProviderInstantiate.#configurationByProvider.set(provider, {
            ...ProviderInstantiate.#configurationByProvider.get(provider), alias,
        });
    }

    // Register a preconstructed handle under the same route+tuning identity as
    // constructed providers. An injected handle must not shadow a later operator
    // tuning projection merely because its wire route is unchanged.
    static registerInstance(
        provider: Provider,
        spec: ProviderSpec,
        env: NodeJS.ProcessEnv = process.env,
        effort?: Effort,
    ): void {
        ProviderInstantiate.#configurationByProvider.set(provider, { alias: spec.alias ?? null, provider: spec.provider });
        ProviderInstantiate.#registeredInstances.set(
            ProviderInstantiate.#cacheKey(spec, env, effort),
            provider,
        );
    }

    static async instantiateProvider(
        rawRoute: ProviderSpec,
        env: NodeJS.ProcessEnv = process.env,
        effort?: Effort,
    ): Promise<Provider> {
        const route = candidatesOfSpec(rawRoute)[0];
        if (env === process.env) {
            const registered = ProviderInstantiate.#registeredInstances.get(
                ProviderInstantiate.#cacheKey(route, env, effort),
            );
            if (registered !== undefined) {
                if (effort !== undefined
                    && !registered.supportedEfforts.includes(effort)) {
                    throw new UnsupportedEffortError(
                        `provider:${route.provider}`,
                        effort,
                        registered.supportedEfforts,
                    );
                }
                return registered;
            }
            const key = ProviderInstantiate.#cacheKey(route, env, effort);
            let cached = ProviderInstantiate.#instances.get(key);
            if (cached === undefined) {
                cached = ProviderInstantiate.#instantiate(route, env, effort);
                ProviderInstantiate.#instances.set(key, cached);
                cached.catch(() => ProviderInstantiate.#instances.delete(key)); // a failed construct never poisons the cache
            }
            return cached;
        }
        return ProviderInstantiate.#instantiate(route, env, effort); // custom env (tests) — never cached
    }

    static #identityKey(route: ProviderSpec): string {
        return `${route.alias ?? ""}|${route.provider}|${route.model}|${route.baseUrl ?? ""}`;
    }

    static #cacheKey(route: ProviderSpec, env: NodeJS.ProcessEnv, effort?: Effort): string {
        const scoped = ProviderInstantiate.#scopedEnv(route, env, effort);
        const providerPrefix = route.provider.replaceAll(/[^a-zA-Z0-9]/g, "_").toUpperCase();
        const providerAttributionKey = `PLURNK_PROVIDERS_PROVIDER_${providerPrefix}_ATTRIBUTION_HEADERS`;
        const providerKeyFileKey = `PLURNK_PROVIDERS_PROVIDER_${providerPrefix}_API_KEY_FILE`;
        const providerInputModalitiesKey = `PLURNK_PROVIDERS_PROVIDER_${providerPrefix}_INPUT_MODALITIES`;
        const tuning = [
            ...PROVIDERS_KNOBS.map((name) => [name, scoped[name] ?? ""]),
            [providerAttributionKey, scoped[providerAttributionKey] ?? ""],
            [providerKeyFileKey, scoped[providerKeyFileKey] ?? ""],
            [providerInputModalitiesKey, scoped[providerInputModalitiesKey] ?? ""],
        ];
        return `${ProviderInstantiate.#identityKey(route)}|${JSON.stringify(tuning)}`;
    }

    static #scopedEnv(
        route: ProviderSpec,
        env: NodeJS.ProcessEnv,
        effort?: Effort,
    ): NodeJS.ProcessEnv {
        const scoped = route.alias === undefined ? env : scopeEnvToAlias(env, route.alias);
        return effort === undefined
            ? scoped
            : { ...scoped, PLURNK_PROVIDERS_EFFORT: effort };
    }

    static configuredEffort(
        route: ProviderSpec,
        env: NodeJS.ProcessEnv = process.env,
    ): Effort {
        const leaf = candidatesOfSpec(route)[0];
        let scoped = leaf.alias === undefined ? env : scopeEnvToAlias(env, leaf.alias);
        if (route.alias !== undefined && route.alias !== leaf.alias) {
            scoped = scopeEnvToAlias(scoped, route.alias);
        }
        const value = scoped.PLURNK_PROVIDERS_EFFORT;
        const selection = route.alias === undefined
            ? `Model route '${route.provider}/${route.model}'`
            : `Provider alias '${route.alias}'`;
        return parseEffort(value, `${selection} effort`);
    }

    static async #instantiate(
        route: ProviderSpec,
        env: NodeJS.ProcessEnv,
        effort?: Effort,
    ): Promise<Provider> {
        const provider = await ProviderInstantiate.#construct(route, env, effort);
        ProviderInstantiate.#configurationByProvider.set(provider, { alias: route.alias ?? null, provider: route.provider });
        return provider;
    }

    static async #construct(
        route: ProviderSpec,
        env: NodeJS.ProcessEnv,
        effort?: Effort,
    ): Promise<Provider> {
        // {§operator-config-precedence} — promote the alias-scoped provider-knob family
        // (PLURNK_PROVIDERS_*_<alias>) to
        // bare BEFORE construction, so per-alias tuning and generation-envelope pins bind.
        env = ProviderInstantiate.#scopedEnv(route, env, effort);
        return ProviderInstantiate.#constructWith(route, env);
    }

    static async #constructWith(route: ProviderSpec, env: NodeJS.ProcessEnv): Promise<Provider> {
        return instantiateFrameworkProvider(
            route.provider,
            env,
            route.model,
            (specifier) => Meta.importPackage(specifier, INSTALLED_DISCOVERY_CWD),
            (opts) => discoverProviders({ ...opts, cwd: INSTALLED_DISCOVERY_CWD, env }),
            route.baseUrl,
            // #construct already materialized the alias-scoped environment.
            undefined,
        );
    }

    // Convenience: resolve + instantiate in one call. Returns null when no
    // PLURNK_MODEL is set (caller decides what 'no provider' means).
    static async loadActiveProvider(env: NodeJS.ProcessEnv = process.env): Promise<Provider | null> {
        const route = resolveActiveRoute(env); // PLURNK_MODEL resolves one alias or direct route — {§provider-instantiation}
        if (route === null) return null;
        return ProviderInstantiate.instantiateProvider(route, env);
    }
}
