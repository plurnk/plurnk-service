import {
    configuredCapabilityScopes,
    isLoopbackHost,
    isMalformedCapabilityScope,
} from "@plurnk/plurnk-contracts";
import { ConfigurationError, Knob } from "@plurnk/plurnk-meta";

export { isLoopbackHost };

export interface TrustedWagIssuer {
    readonly issuer: string;
    readonly scopes: readonly string[];
}

export interface ModuleOptions {
    readonly env?: NodeJS.ProcessEnv;
    readonly issuer?: string;
    readonly clientId?: string;
    readonly audience?: string;
    readonly callbackUrl?: string;
    readonly scopes?: readonly string[] | string;
    readonly allowedUsers?: readonly string[] | string;
    readonly allowedWorkloads?: readonly string[] | string;
    readonly delegates?: readonly string[] | string;
    readonly wagIssuer?: string;
    readonly wagTtlSeconds?: number;
    readonly wagIssuers?: ReadonlyArray<{ readonly issuer: string; readonly scopes?: readonly string[] }> | string;
    readonly allowOrigin?: string;
    readonly fetch?: typeof globalThis.fetch;
}

export interface ResolvedModuleOptions {
    readonly authenticates: boolean;
    readonly hostsJwks: boolean;
    readonly hostsWagTokenEndpoint: boolean;
    readonly issuer: string;
    readonly clientId: string;
    readonly audience: string;
    readonly callbackUrl: string;
    readonly scopes: readonly string[];
    readonly allowedUsers: readonly string[];
    readonly allowedWorkloads: readonly string[];
    readonly delegates: readonly string[];
    readonly wagIssuer: string;
    readonly wagTtlSeconds: number;
    readonly wagIssuers: readonly TrustedWagIssuer[];
    readonly allowOrigin: string;
    readonly fetch?: typeof globalThis.fetch;
}

export const normalizeIssuerUrl = (raw: string, name: string): string => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return "";
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new ConfigurationError(name, `${name} must be a valid URL; got ${JSON.stringify(raw)}.`);
    }
    if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.search.length > 0 || parsed.hash.length > 0) {
        throw new ConfigurationError(name, `${name} must not include credentials, query parameters, or fragments; got ${JSON.stringify(raw)}.`);
    }
    const allowedScheme = parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
    if (!allowedScheme) {
        throw new ConfigurationError(name, `${name} must use https:// (or loopback http:// for local testing); got ${JSON.stringify(raw)}.`);
    }
    if (trimmed.endsWith("/")) {
        return `${parsed.origin}${parsed.pathname}`;
    }
    return `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`;
};

const normalizeCallbackUrl = (raw: string, name: string): string => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return "";
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new ConfigurationError(name, `${name} must be a valid http(s) URL; got ${JSON.stringify(raw)}.`);
    }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username.length > 0 || parsed.password.length > 0 || parsed.hash.length > 0) {
        throw new ConfigurationError(name, `${name} must be an http(s) URL without credentials or fragment; got ${JSON.stringify(raw)}.`);
    }
    return parsed.href;
};

const normalizeAllowOrigin = (raw: string, name: string): string => {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed === "*") return trimmed;
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new ConfigurationError(name, `${name} must be empty, "*", or a single http(s) origin; got ${JSON.stringify(raw)}.`);
    }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.origin !== trimmed) {
        throw new ConfigurationError(name, `${name} must be empty, "*", or a single http(s) origin; got ${JSON.stringify(raw)}.`);
    }
    return parsed.origin;
};

const readStringOption = (
    options: ModuleOptions,
    env: NodeJS.ProcessEnv,
    option: "issuer" | "clientId" | "audience" | "callbackUrl" | "allowOrigin" | "wagIssuer",
    key: string,
): string => {
    const explicit = options[option];
    if (explicit === undefined) {
        return Knob.text(key, env);
    }
    if (typeof explicit !== "string") {
        throw new ConfigurationError(key, `ModuleOptions.${option} must be a string; got ${JSON.stringify(explicit)}.`);
    }
    return explicit;
};

const RFC6749_SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/u;

const validateScopeTokens = (tokens: readonly string[], key: string): readonly string[] => {
    const normalized = Object.freeze([...new Set(tokens.map((s) => s.trim()).filter((s) => s.length > 0))]);
    const invalidTokens = normalized.filter((s) => !RFC6749_SCOPE_TOKEN.test(s));
    if (invalidTokens.length > 0) {
        throw new ConfigurationError(
            key,
            `${key} contains invalid RFC 6749 scope token(s): ${invalidTokens.map((s) => JSON.stringify(s)).join(", ")}.`,
        );
    }
    const malformed = normalized.filter((s) => isMalformedCapabilityScope(s));
    if (malformed.length > 0) {
        throw new ConfigurationError(
            key,
            `${key} contains malformed capability scope(s): ${malformed.join(", ")}.`,
        );
    }
    return normalized;
};

const parseScopes = (raw: readonly string[] | string, key = "PLURNK_AUTH_SCOPES"): readonly string[] => {
    const items = typeof raw === "string"
        ? raw.split(/[\s,]+/u)
        : Array.isArray(raw) && raw.every((item): item is string => typeof item === "string")
            ? raw.flatMap((item) => item.split(/[\s,]+/u))
            : null;
    if (items === null) {
        throw new ConfigurationError(key, `${key} must be a string or string array; got ${JSON.stringify(raw)}.`);
    }
    return validateScopeTokens(items, key);
};

const parseCommaList = (raw: readonly string[] | string, key: string): readonly string[] => {
    const items = typeof raw === "string"
        ? raw.split(",")
        : Array.isArray(raw) && raw.every((item): item is string => typeof item === "string")
            ? raw
            : null;
    if (items === null) {
        throw new ConfigurationError(key, `${key} must be a comma-separated string or string array; got ${JSON.stringify(raw)}.`);
    }
    return Object.freeze([...new Set(items.map((u) => u.trim()).filter((u) => u.length > 0))]);
};

const parseWagTtlSeconds = (options: ModuleOptions, env: NodeJS.ProcessEnv): number => {
    if (options.wagTtlSeconds !== undefined) {
        if (!Number.isInteger(options.wagTtlSeconds) || options.wagTtlSeconds < 1 || options.wagTtlSeconds > 3600) {
            throw new ConfigurationError(
                "PLURNK_AUTH_WAG_TTL_SECONDS",
                `PLURNK_AUTH_WAG_TTL_SECONDS must be an integer between 1 and 3600; got ${String(options.wagTtlSeconds)}.`,
            );
        }
        return options.wagTtlSeconds;
    }
    const value = Knob.integer("PLURNK_AUTH_WAG_TTL_SECONDS", 1, env);
    if (value > 3600) {
        throw new ConfigurationError(
            "PLURNK_AUTH_WAG_TTL_SECONDS",
            `PLURNK_AUTH_WAG_TTL_SECONDS must be between 1 and 3600; got ${value}.`,
        );
    }
    return value;
};

const parseWagIssuers = (
    raw: ModuleOptions["wagIssuers"],
    defaultCapScopes: readonly string[],
): readonly TrustedWagIssuer[] => {
    if (raw === undefined) return [];
    const fallbackScopes = defaultCapScopes.length > 0 ? defaultCapScopes : ["acp"];
    const byIssuer = new Map<string, TrustedWagIssuer>();

    if (typeof raw === "string") {
        const entries = raw
            .split(/[;,]+/u)
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0);
        for (const entry of entries) {
            const eq = entry.indexOf("=");
            const rawIssuer = eq === -1 ? entry : entry.slice(0, eq);
            const rawScopes = eq === -1 ? "" : entry.slice(eq + 1).trim();
            const normalizedIssuer = normalizeIssuerUrl(rawIssuer, "PLURNK_AUTH_WAG_ISSUERS").replace(/\/+$/u, "");
            if (normalizedIssuer.length === 0) {
                throw new ConfigurationError(
                    "PLURNK_AUTH_WAG_ISSUERS",
                    `PLURNK_AUTH_WAG_ISSUERS entry ${JSON.stringify(entry)} is missing an issuer URL.`,
                );
            }
            const parsedScopes = rawScopes.length > 0
                ? validateScopeTokens(rawScopes.split(/\s+/u), "PLURNK_AUTH_WAG_ISSUERS")
                : fallbackScopes;
            if (configuredCapabilityScopes(parsedScopes).length === 0) {
                throw new ConfigurationError(
                    "PLURNK_AUTH_WAG_ISSUERS",
                    `PLURNK_AUTH_WAG_ISSUERS entry for '${normalizedIssuer}' must grant at least one capability scope.`,
                );
            }
            byIssuer.set(normalizedIssuer, Object.freeze({ issuer: normalizedIssuer, scopes: parsedScopes }));
        }
        return Object.freeze([...byIssuer.values()]);
    }

    if (!Array.isArray(raw)) {
        throw new ConfigurationError(
            "PLURNK_AUTH_WAG_ISSUERS",
            `PLURNK_AUTH_WAG_ISSUERS must be a string or array; got ${JSON.stringify(raw)}.`,
        );
    }
    for (const item of raw) {
        const normalizedIssuer = normalizeIssuerUrl(item.issuer, "ModuleOptions.wagIssuers").replace(/\/+$/u, "");
        if (normalizedIssuer.length === 0) {
            throw new ConfigurationError("PLURNK_AUTH_WAG_ISSUERS", "wagIssuers entry issuer must be non-empty.");
        }
        const parsedScopes = item.scopes !== undefined && item.scopes.length > 0
            ? validateScopeTokens(item.scopes, "PLURNK_AUTH_WAG_ISSUERS")
            : fallbackScopes;
        if (configuredCapabilityScopes(parsedScopes).length === 0) {
            throw new ConfigurationError(
                "PLURNK_AUTH_WAG_ISSUERS",
                `PLURNK_AUTH_WAG_ISSUERS entry for '${normalizedIssuer}' must grant at least one capability scope.`,
            );
        }
        byIssuer.set(normalizedIssuer, Object.freeze({ issuer: normalizedIssuer, scopes: parsedScopes }));
    }
    return Object.freeze([...byIssuer.values()]);
};

// {§auth-configuration} — reads and validates OIDC resource-server and WAG configuration from the assembled floor.
export const resolveModuleOptions = (options: ModuleOptions = {}): ResolvedModuleOptions => {
    const env = options.env === undefined ? process.env : options.env;
    const issuerName = options.issuer === undefined ? "PLURNK_AUTH_ISSUER" : "ModuleOptions.issuer";
    const wagIssuerName = options.wagIssuer === undefined ? "PLURNK_AUTH_WAG_ISSUER" : "ModuleOptions.wagIssuer";
    const callbackName = options.callbackUrl === undefined ? "PLURNK_AUTH_CALLBACK" : "ModuleOptions.callbackUrl";
    const allowOriginName = options.allowOrigin === undefined ? "PLURNK_AUTH_ALLOW_ORIGIN" : "ModuleOptions.allowOrigin";

    const issuer = normalizeIssuerUrl(readStringOption(options, env, "issuer", "PLURNK_AUTH_ISSUER"), issuerName);
    const wagIssuer = normalizeIssuerUrl(
        readStringOption(options, env, "wagIssuer", "PLURNK_AUTH_WAG_ISSUER"),
        wagIssuerName,
    ).replace(/\/+$/u, "");
    const clientId = readStringOption(options, env, "clientId", "PLURNK_AUTH_CLIENT_ID").trim();
    const explicitAudience = readStringOption(options, env, "audience", "PLURNK_AUTH_AUDIENCE").trim();
    const audience = explicitAudience.length > 0 ? explicitAudience : clientId;
    const callbackUrl = normalizeCallbackUrl(readStringOption(options, env, "callbackUrl", "PLURNK_AUTH_CALLBACK"), callbackName);
    const scopes = parseScopes(options.scopes === undefined ? Knob.text("PLURNK_AUTH_SCOPES", env) : options.scopes);
    const allowedUsers = parseCommaList(options.allowedUsers === undefined ? Knob.text("PLURNK_AUTH_USERS", env) : options.allowedUsers, "PLURNK_AUTH_USERS");
    const allowedWorkloads = parseCommaList(
        options.allowedWorkloads === undefined ? Knob.text("PLURNK_AUTH_WORKLOADS", env) : options.allowedWorkloads,
        "PLURNK_AUTH_WORKLOADS",
    );
    const delegates = parseCommaList(options.delegates === undefined ? Knob.text("PLURNK_AUTH_DELEGATES", env) : options.delegates, "PLURNK_AUTH_DELEGATES");
    const wagTtlSeconds = parseWagTtlSeconds(options, env);
    const wagIssuers = parseWagIssuers(
        options.wagIssuers === undefined ? Knob.text("PLURNK_AUTH_WAG_ISSUERS", env) : options.wagIssuers,
        configuredCapabilityScopes(scopes),
    );
    const allowOrigin = normalizeAllowOrigin(readStringOption(options, env, "allowOrigin", "PLURNK_AUTH_ALLOW_ORIGIN"), allowOriginName);

    const hostsWagTokenEndpoint = wagIssuers.length > 0;
    const hostsJwks = wagIssuer.length > 0 || hostsWagTokenEndpoint;
    const authenticates = issuer.length > 0 || hostsWagTokenEndpoint;

    return {
        authenticates,
        hostsJwks,
        hostsWagTokenEndpoint,
        issuer,
        clientId,
        audience,
        callbackUrl,
        scopes,
        allowedUsers,
        allowedWorkloads,
        delegates,
        wagIssuer,
        wagTtlSeconds,
        wagIssuers,
        allowOrigin,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    };
};
