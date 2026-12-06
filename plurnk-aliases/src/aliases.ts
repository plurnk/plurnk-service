// The model-alias cascade imports no provider, tokenizer, or discovery machinery.
//
// PLURNK_MODEL_<alias>=<selector>[,<selector>...] declares an alias or ordered route chain;
// PLURNK_MODEL selects a declared alias, exact <provider>/<model> route, or comma-separated
// ordered route chain. The provider segment is the first "/"-delimited field; the model id is
// the remainder (it may itself contain "/"). Aliases are case-folded (the .env key suffix
// downcased). PLURNK_BASEURL_<alias> attaches a per-alias endpoint override to a direct route.

import type { ProviderAlias, ProviderSpec } from "./types.ts";
import ConfigurationError from "@plurnk/plurnk-meta/configuration-error";

export const candidatesOfSpec = (spec: ProviderSpec): readonly ProviderSpec[] =>
    spec.candidates !== undefined && spec.candidates.length > 0 ? spec.candidates : [spec];

export const selectorNeedsAliases = (selector: string): boolean => {
    const trimmed = selector.trim();
    if (trimmed.length === 0) return false;
    return trimmed.split(",").some((part) => !part.trim().includes("/"));
};

const candidateIdentity = (spec: ProviderSpec): string =>
    `${spec.alias ?? ""}|${spec.provider}|${spec.model}|${spec.baseUrl ?? ""}`;

const dedupeCandidates = (items: readonly ProviderSpec[]): ProviderSpec[] => {
    const seen = new Set<string>();
    const out: ProviderSpec[] = [];
    for (const raw of items) {
        const leaf: ProviderSpec = {
            ...(raw.alias === undefined ? {} : { alias: raw.alias }),
            provider: raw.provider,
            model: raw.model,
            ...(raw.baseUrl === undefined ? {} : { baseUrl: raw.baseUrl }),
        };
        const id = candidateIdentity(leaf);
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(leaf);
    }
    return out;
};

// {§alias-declaration} PLURNK_BASEURL_<alias>: per-alias endpoint override, case-folded on the alias
// to match PLURNK_MODEL_<alias>. Lets two aliases on the same provider name target
// different self-hosted boxes (openai/ollama), the one thing a per-name base-URL
// var can't express.
const parseBaseUrls = (env: NodeJS.ProcessEnv): Map<string, { key: string; value: string }> => {
    const out = new Map<string, { key: string; value: string }>();
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined || value.length === 0) continue;
        if (!key.startsWith("PLURNK_BASEURL_")) continue;
        const aliasRaw = key.slice("PLURNK_BASEURL_".length);
        if (aliasRaw.length === 0) continue;
        const alias = aliasRaw.toLowerCase();
        const existing = out.get(alias);
        if (existing !== undefined) {
            throw new ConfigurationError(key, `Duplicate base-URL override "${alias}": ${existing.key} and ${key} case-fold to the same alias.`);
        }
        out.set(alias, { key, value });
    }
    return out;
};

export const parseAliasesFromEnv = (env: NodeJS.ProcessEnv = process.env): ProviderAlias[] => {
    const rawDeclarations = new Map<string, { key: string; value: string }>();
    const baseUrls = parseBaseUrls(env);
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined || value.length === 0) continue;
        if (!key.startsWith("PLURNK_MODEL_")) continue;
        if (key === "PLURNK_MODEL_CHILD") continue; // {§alias-declaration}
        const aliasRaw = key.slice("PLURNK_MODEL_".length);
        if (aliasRaw.length === 0) continue;
        const alias = aliasRaw.toLowerCase();
        // Aliases are case-folded, so PLURNK_MODEL_opus and PLURNK_MODEL_OPUS
        // collide. Surface the ambiguity rather than silently picking one.
        if (rawDeclarations.has(alias)) {
            throw new ConfigurationError(key, `Duplicate provider alias "${alias}": multiple PLURNK_MODEL_* keys case-fold to the same alias. Rename one.`);
        }
        rawDeclarations.set(alias, { key, value });
    }
    // A base-URL override with no matching alias is a typo, not a silent no-op.
    const unmatched = [...baseUrls.keys()].filter((a) => !rawDeclarations.has(a));
    if (unmatched.length > 0) {
        throw new ConfigurationError(
            baseUrls.get(unmatched[0])!.key,
            `PLURNK_BASEURL_* override(s) with no matching PLURNK_MODEL_* alias: ${unmatched.join(", ")}. Declare the alias or remove the override.`,
        );
    }

    const resolved = new Map<string, ProviderAlias>();
    const visiting = new Set<string>();
    const stack: string[] = [];

    const resolveAlias = (alias: string): ProviderAlias => {
        const cached = resolved.get(alias);
        if (cached !== undefined) return cached;
        const decl = rawDeclarations.get(alias)!;
        const { key, value } = decl;
        const tokens = value.split(",").map((part) => part.trim());
        if (tokens.some((part) => part.length === 0)) {
            throw new ConfigurationError(key, `${key} contains an empty route segment in '${value}'.`);
        }
        if (tokens.length === 1 && tokens[0].includes("/")) {
            const token = tokens[0];
            const slash = token.indexOf("/");
            if (slash <= 0 || slash >= token.length - 1) {
                throw new ConfigurationError(key, `${key} '${value}' is not a valid <provider>/<model> route.`);
            }
            const baseUrl = baseUrls.get(alias)?.value;
            const entry: ProviderAlias = {
                alias,
                provider: token.slice(0, slash),
                model: token.slice(slash + 1),
                ...(baseUrl !== undefined ? { baseUrl } : {}),
            };
            resolved.set(alias, entry);
            return entry;
        }
        if (baseUrls.has(alias)) {
            const baseUrlKey = baseUrls.get(alias)!.key;
            throw new ConfigurationError(
                baseUrlKey,
                `${baseUrlKey} requires ${key} to declare a single direct <provider>/<model> route; attach endpoint overrides to the concrete route aliases in the chain.`,
            );
        }
        visiting.add(alias);
        stack.push(alias);
        try {
            const expanded: ProviderSpec[] = [];
            for (const token of tokens) {
                if (token.includes("/")) {
                    const slash = token.indexOf("/");
                    if (slash <= 0 || slash >= token.length - 1) {
                        throw new ConfigurationError(key, `${key} contains invalid route '${token}'; expected <provider>/<model> or a declared alias.`);
                    }
                    expanded.push({ provider: token.slice(0, slash), model: token.slice(slash + 1) });
                    continue;
                }
                const ref = token.toLowerCase();
                if (visiting.has(ref)) {
                    throw new ConfigurationError(key, `Alias cycle detected in ${key}: ${[...stack, ref].join(" -> ")}.`);
                }
                if (!rawDeclarations.has(ref)) {
                    throw new ConfigurationError(key, `${key} references undeclared alias '${token}'; expected a declared alias or <provider>/<model> route.`);
                }
                const target = resolveAlias(ref);
                expanded.push(...candidatesOfSpec(target));
            }
            const leaves = dedupeCandidates(expanded);
            const primary = leaves[0];
            const entry: ProviderAlias = {
                alias,
                provider: primary.provider,
                model: primary.model,
                ...(primary.baseUrl !== undefined ? { baseUrl: primary.baseUrl } : {}),
                candidates: leaves,
            };
            resolved.set(alias, entry);
            return entry;
        } finally {
            stack.pop();
            visiting.delete(alias);
        }
    };

    const out: ProviderAlias[] = [];
    for (const alias of rawDeclarations.keys()) {
        out.push(resolveAlias(alias));
    }
    return out;
};

export const resolveModelSelectorChain = (
    selector: string,
    aliases: readonly ProviderAlias[],
): readonly ProviderSpec[] | null => {
    const trimmed = selector.trim();
    if (trimmed.length === 0) return null;
    const tokens = trimmed.split(",").map((part) => part.trim());
    if (tokens.some((part) => part.length === 0)) return null;
    const expanded: ProviderSpec[] = [];
    for (const token of tokens) {
        if (token.includes("/")) {
            const slash = token.indexOf("/");
            if (slash <= 0 || slash >= token.length - 1) return null;
            expanded.push({ provider: token.slice(0, slash), model: token.slice(slash + 1) });
            continue;
        }
        const found = aliases.find((entry) => entry.alias === token.toLowerCase());
        if (found === undefined) return null;
        expanded.push(...candidatesOfSpec(found));
    }
    return dedupeCandidates(expanded);
};

export const resolveModelSelector = (
    selector: string,
    aliases: readonly ProviderAlias[],
): ProviderSpec | null => {
    const trimmed = selector.trim();
    if (trimmed.length === 0) return null;
    if (!trimmed.includes(",")) {
        const slash = trimmed.indexOf("/");
        if (slash > 0 && slash < trimmed.length - 1) {
            return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
        }
        if (slash !== -1) return null;
        return aliases.find((alias) => alias.alias === trimmed.toLowerCase()) ?? null;
    }
    const chain = resolveModelSelectorChain(trimmed, aliases);
    if (chain === null || chain.length === 0) return null;
    if (chain.length === 1) return chain[0];
    return { ...chain[0], candidates: chain };
};

const configuredRoute = (env: NodeJS.ProcessEnv, key: "PLURNK_MODEL" | "PLURNK_MODEL_CHILD"): ProviderSpec | null => {
    const selected = env[key];
    if (selected === undefined || (key === "PLURNK_MODEL" && selected.length === 0)) return null;
    const aliases = selectorNeedsAliases(selected) ? parseAliasesFromEnv(env) : [];
    const route = resolveModelSelector(selected, aliases);
    if (route === null) {
        throw new ConfigurationError(
            key,
            `${key} '${selected}' is neither a declared alias nor a valid provider/model route or comma-separated route chain.`,
        );
    }
    return route;
};

// {§alias-declaration} PLURNK_MODEL selects a declared alias, exact route, or comma-separated route chain.
export const resolveActiveRoute = (env: NodeJS.ProcessEnv = process.env): ProviderSpec | null => configuredRoute(env, "PLURNK_MODEL");

// {§alias-parse} PLURNK_MODEL_CHILD resolves the same vocabulary; absent means inherit.
export const resolveChildRoute = (env: NodeJS.ProcessEnv = process.env): ProviderSpec | null => configuredRoute(env, "PLURNK_MODEL_CHILD");

export const resolveActiveRouteChain = (env: NodeJS.ProcessEnv = process.env): readonly ProviderSpec[] | null => {
    const active = resolveActiveRoute(env);
    return active === null ? null : candidatesOfSpec(active);
};

export const resolveChildRouteChain = (env: NodeJS.ProcessEnv = process.env): readonly ProviderSpec[] | null => {
    const child = resolveChildRoute(env);
    return child === null ? null : candidatesOfSpec(child);
};
