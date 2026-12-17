// {§mcp-ema} — Outbound Enterprise-Managed Authorization (io.modelcontextprotocol/enterprise-managed-authorization,
// RFC 8693 ID-JAG token exchange + RFC 7523 jwt-bearer grant) and per-(subject, scope) token caching.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
    assertSecureTokenEndpoint,
    buildDiscoveryUrls,
    checkResourceAllowed,
    discoverOAuthProtectedResourceMetadata,
    exchangeJwtAuthGrant,
    extractWWWAuthenticateParams,
    requestJwtAuthorizationGrant,
    resourceUrlFromServerUrl,
    type AuthProvider,
    type FetchLike,
} from "@modelcontextprotocol/client";
import { isRecord } from "@plurnk/plurnk-contracts";
import { currentMcpCaller } from "./wag.ts";

const emaBootstrapStorage = new AsyncLocalStorage<boolean>();

export const runWithEmaCatalogBootstrap = <T>(
    allow: boolean,
    fn: () => Promise<T>,
): Promise<T> => {
    if (!allow) return fn();
    return emaBootstrapStorage.run(true, fn);
};

const isEmaCatalogBootstrap = (): boolean => emaBootstrapStorage.getStore() === true;

const trimTrailingSlashes = (value: string): string => value.replace(/\/+$/u, "");

const extractJwtSubject = (jwt: string): string | undefined => {
    const parts = jwt.trim().split(".");
    if (parts.length !== 3 || parts[1] === undefined) return undefined;
    try {
        const payload: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        if (isRecord(payload) && typeof payload.sub === "string" && payload.sub.trim().length > 0) {
            return payload.sub.trim();
        }
    } catch {
        // Malformed payload is rejected at IdP exchange.
    }
    return undefined;
};

const tokenDigest = (jwt: string): string =>
    createHash("sha256").update(jwt, "utf8").digest("hex").slice(0, 16);

export class EmaExchangeError extends Error {
    readonly code: string;
    readonly status?: number;

    constructor(code: string, message: string, status?: number, cause?: unknown) {
        super(message, cause === undefined ? undefined : { cause });
        this.name = "EmaExchangeError";
        this.code = code;
        this.status = status;
    }
}

export interface EmaAuthProviderOptions {
    readonly alias: string;
    readonly serverUrl: string;
    readonly idpIssuer: string;
    readonly idpClientId: string;
    readonly idpClientSecret?: string;
    readonly clientId: string;
    readonly clientSecret?: string;
    readonly fallbackIdToken?: string;
    readonly expectedIssuer?: string;
    readonly scope?: string;
    readonly requireCallerPrincipal?: boolean;
}

interface DiscoveredAsMetadata {
    readonly issuer: string;
    readonly tokenEndpoint: string;
    readonly supportsJwtBearer: boolean;
}

interface DiscoveredEmaEndpoints {
    readonly idpIssuer: string;
    readonly idpTokenEndpoint: URL;
    readonly asIssuer: string;
    readonly asTokenEndpoint: URL;
    readonly resourceUrl: string;
}

interface ActiveEmaCaller {
    readonly subject: string;
    readonly idToken: string;
}

interface CachedEmaToken {
    readonly accessToken: string;
    readonly refreshAtMs: number | null;
    readonly idTokenHash: string;
}

const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const REFRESH_SKEW_MS = 15_000;
const MAX_CACHED_SUBJECT_TOKENS = 256;

const fetchOAuthOrOidcMetadata = async (
    issuerUrl: string,
    fetchFn: FetchLike,
    roleLabel: string,
): Promise<DiscoveredAsMetadata | null> => {
    const expectedClean = trimTrailingSlashes(issuerUrl);
    for (const { url: endpointUrl } of buildDiscoveryUrls(issuerUrl)) {
        const response = await fetchFn(endpointUrl, {
            headers: { accept: "application/json" },
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            if (response.status < 500 || response.status === 502) continue;
            throw new EmaExchangeError(
                "oauth-ema-failed",
                `HTTP ${response.status} loading ${roleLabel} metadata from ${endpointUrl.href}.`,
                response.status,
            );
        }
        const raw: unknown = await response.json().catch(() => null);
        if (!isRecord(raw) || typeof raw.issuer !== "string" || raw.issuer.length === 0) {
            continue;
        }
        const discoveredIssuer = trimTrailingSlashes(raw.issuer);
        if (discoveredIssuer !== expectedClean) {
            throw new EmaExchangeError(
                "oauth-ema-failed",
                `${roleLabel} metadata issuer '${discoveredIssuer}' does not match '${expectedClean}'.`,
            );
        }
        if (typeof raw.token_endpoint !== "string" || raw.token_endpoint.length === 0) {
            continue;
        }
        const grantTypes = Array.isArray(raw.grant_types_supported)
            ? raw.grant_types_supported.filter((g): g is string => typeof g === "string")
            : undefined;
        return {
            issuer: discoveredIssuer,
            tokenEndpoint: raw.token_endpoint,
            supportsJwtBearer: grantTypes === undefined || grantTypes.includes(JWT_BEARER_GRANT),
        };
    }
    return null;
};

export class EmaAuthProvider implements AuthProvider {
    readonly #options: EmaAuthProviderOptions;
    #fetchFn: FetchLike = fetch;
    #resourceMetadataUrl: URL | undefined;
    #challengeScope: string | undefined;
    #discovered: DiscoveredEmaEndpoints | undefined;
    #discoveryInFlight: Promise<DiscoveredEmaEndpoints | null> | undefined;
    readonly #tokens = new Map<string, CachedEmaToken>();
    readonly #exchanges = new Map<string, Promise<string>>();

    constructor(options: EmaAuthProviderOptions) {
        this.#options = options;
    }

    bindFetch(fetchFn: FetchLike): void {
        this.#fetchFn = fetchFn;
    }

    get bootstrapSubject(): string | undefined {
        const fallback = this.#options.fallbackIdToken?.trim();
        if (fallback === undefined || fallback.length === 0) return undefined;
        return extractJwtSubject(fallback) ?? "__bootstrap__";
    }

    resolveCaller(allowBootstrapFallback = isEmaCatalogBootstrap()): ActiveEmaCaller | null {
        const caller = currentMcpCaller();
        const callerToken = caller?.principalIdToken?.trim();
        if (callerToken !== undefined && callerToken.length > 0) {
            const subject = caller?.principalSubject ?? extractJwtSubject(callerToken) ?? "principal";
            return { subject, idToken: callerToken };
        }
        const fallback = this.#options.fallbackIdToken?.trim();
        if (
            (this.#options.requireCallerPrincipal !== true || allowBootstrapFallback) &&
            fallback !== undefined &&
            fallback.length > 0
        ) {
            const subject = extractJwtSubject(fallback) ?? "__bootstrap__";
            return { subject, idToken: fallback };
        }
        return null;
    }

    #effectiveScope(): string | undefined {
        const configured = this.#options.scope?.trim();
        if (configured !== undefined && configured.length > 0) {
            return configured;
        }
        const challenged = this.#challengeScope?.trim();
        return challenged !== undefined && challenged.length > 0 ? challenged : undefined;
    }

    #cacheKey(subject: string, scope: string | undefined): string {
        return `${subject}\0${scope ?? ""}`;
    }

    async #discover(requireEndpoint: boolean, fetchFn: FetchLike): Promise<DiscoveredEmaEndpoints | null> {
        if (this.#discovered !== undefined) {
            return this.#discovered;
        }
        if (!requireEndpoint && this.#discoveryInFlight !== undefined) {
            return this.#discoveryInFlight;
        }
        const run = (async (): Promise<DiscoveredEmaEndpoints | null> => {
            let resourceMetadata: Awaited<ReturnType<typeof discoverOAuthProtectedResourceMetadata>> | undefined;
            try {
                resourceMetadata = await discoverOAuthProtectedResourceMetadata(
                    this.#options.serverUrl,
                    {
                        ...(this.#resourceMetadataUrl === undefined
                            ? {}
                            : { resourceMetadataUrl: this.#resourceMetadataUrl }),
                    },
                    fetchFn,
                );
            } catch (error) {
                if (error instanceof TypeError) {
                    throw error;
                }
            }

            const candidateAsUrls =
                resourceMetadata?.authorization_servers !== undefined &&
                resourceMetadata.authorization_servers.length > 0
                    ? [...resourceMetadata.authorization_servers]
                    : [String(new URL("/", this.#options.serverUrl))];

            const expectedClean =
                this.#options.expectedIssuer === undefined
                    ? undefined
                    : trimTrailingSlashes(this.#options.expectedIssuer);

            let chosenAs: DiscoveredAsMetadata | null = null;
            let fallbackAs: DiscoveredAsMetadata | null = null;
            let sawMismatchedIssuer: string | null = null;

            for (const candidateUrl of candidateAsUrls) {
                const candidateClean = trimTrailingSlashes(candidateUrl);
                if (expectedClean !== undefined && candidateClean !== expectedClean) {
                    sawMismatchedIssuer ??= candidateClean;
                    continue;
                }
                const meta = await fetchOAuthOrOidcMetadata(
                    candidateUrl,
                    fetchFn,
                    "Authorization server",
                );
                if (meta === null) continue;
                if (meta.supportsJwtBearer) {
                    chosenAs = meta;
                    break;
                }
                fallbackAs ??= meta;
            }
            chosenAs ??= fallbackAs;

            if (chosenAs === null) {
                if (expectedClean !== undefined && sawMismatchedIssuer !== null) {
                    throw new EmaExchangeError(
                        "oauth-ema-failed",
                        `MCP server '${this.#options.alias}' authorization server issuer '${sawMismatchedIssuer}' does not match configured issuer '${this.#options.expectedIssuer}'.`,
                    );
                }
                if (!requireEndpoint) {
                    return null;
                }
                throw new EmaExchangeError(
                    "oauth-ema-failed",
                    `MCP server '${this.#options.alias}' did not advertise an OAuth token_endpoint for enterprise-managed authorization.`,
                );
            }

            const idpMeta = await fetchOAuthOrOidcMetadata(
                this.#options.idpIssuer,
                fetchFn,
                "Enterprise IdP",
            );
            if (idpMeta === null) {
                throw new EmaExchangeError(
                    "oauth-ema-failed",
                    `Enterprise IdP '${this.#options.idpIssuer}' did not advertise a valid OAuth/OIDC token_endpoint.`,
                );
            }

            let idpTokenEndpoint: URL;
            let asTokenEndpoint: URL;
            try {
                idpTokenEndpoint = assertSecureTokenEndpoint(idpMeta.tokenEndpoint);
                asTokenEndpoint = assertSecureTokenEndpoint(chosenAs.tokenEndpoint);
            } catch (error) {
                throw new EmaExchangeError(
                    "oauth-ema-failed",
                    error instanceof Error ? error.message : String(error),
                    undefined,
                    error,
                );
            }

            let resourceUrl: string;
            if (resourceMetadata?.resource !== undefined && resourceMetadata.resource.length > 0) {
                if (
                    !checkResourceAllowed({
                        requestedResource: this.#options.serverUrl,
                        configuredResource: resourceMetadata.resource,
                    })
                ) {
                    throw new EmaExchangeError(
                        "oauth-ema-failed",
                        `MCP server '${this.#options.alias}' protected resource metadata '${resourceMetadata.resource}' does not match '${this.#options.serverUrl}'.`,
                    );
                }
                resourceUrl = resourceMetadata.resource;
            } else {
                resourceUrl = resourceUrlFromServerUrl(this.#options.serverUrl).href;
            }

            const resolved: DiscoveredEmaEndpoints = {
                idpIssuer: idpMeta.issuer,
                idpTokenEndpoint,
                asIssuer: chosenAs.issuer,
                asTokenEndpoint,
                resourceUrl,
            };
            this.#discovered = resolved;
            return resolved;
        })();
        this.#discoveryInFlight = run;
        try {
            return await run;
        } finally {
            if (this.#discoveryInFlight === run) {
                this.#discoveryInFlight = undefined;
            }
        }
    }

    async #obtainToken(
        active: ActiveEmaCaller,
        scope: string | undefined,
        discovered: DiscoveredEmaEndpoints,
        fetchFn: FetchLike,
    ): Promise<string> {
        const key = this.#cacheKey(active.subject, scope);
        const inflightKey = `${key}\0${tokenDigest(active.idToken)}`;
        const existingExchange = this.#exchanges.get(inflightKey);
        if (existingExchange !== undefined) {
            return existingExchange;
        }
        const pending = this.#exchange(active, scope, discovered, fetchFn, key).finally(() => {
            if (this.#exchanges.get(inflightKey) === pending) {
                this.#exchanges.delete(inflightKey);
            }
        });
        this.#exchanges.set(inflightKey, pending);
        return pending;
    }

    async #exchange(
        active: ActiveEmaCaller,
        scope: string | undefined,
        discovered: DiscoveredEmaEndpoints,
        fetchFn: FetchLike,
        cacheKey: string,
    ): Promise<string> {
        let jwtAuthGrant: string;
        try {
            const jagResult = await requestJwtAuthorizationGrant({
                tokenEndpoint: discovered.idpTokenEndpoint,
                audience: discovered.asIssuer,
                resource: discovered.resourceUrl,
                idToken: active.idToken,
                clientId: this.#options.idpClientId,
                ...(this.#options.idpClientSecret === undefined
                    ? {}
                    : { clientSecret: this.#options.idpClientSecret }),
                ...(scope === undefined ? {} : { scope }),
                fetchFn,
            });
            jwtAuthGrant = jagResult.jwtAuthGrant;
        } catch (error) {
            const reason = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
            throw new EmaExchangeError(
                "oauth-ema-failed",
                `Enterprise IdP '${this.#options.idpIssuer}' rejected ID-JAG token exchange for MCP server '${this.#options.alias}' (${reason}).`,
                undefined,
                error,
            );
        }

        let tokens: Awaited<ReturnType<typeof exchangeJwtAuthGrant>>;
        try {
            tokens = await exchangeJwtAuthGrant({
                tokenEndpoint: discovered.asTokenEndpoint,
                jwtAuthGrant,
                clientId: this.#options.clientId,
                ...(this.#options.clientSecret === undefined
                    ? { authMethod: "none" }
                    : { clientSecret: this.#options.clientSecret, authMethod: "client_secret_basic" }),
                fetchFn,
            });
        } catch (error) {
            const reason = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
            throw new EmaExchangeError(
                "oauth-ema-failed",
                `MCP server '${this.#options.alias}' rejected the ID-JAG authorization grant (${reason}).`,
                undefined,
                error,
            );
        }

        let refreshAtMs: number | null = null;
        if (
            typeof tokens.expires_in === "number" &&
            Number.isFinite(tokens.expires_in) &&
            tokens.expires_in > 0
        ) {
            const ttlMs = tokens.expires_in * 1000;
            const skewMs = Math.min(REFRESH_SKEW_MS, Math.floor(ttlMs / 2));
            refreshAtMs = Date.now() + Math.max(0, ttlMs - skewMs);
        }
        const entry: CachedEmaToken = {
            accessToken: tokens.access_token,
            refreshAtMs,
            idTokenHash: tokenDigest(active.idToken),
        };
        this.#tokens.delete(cacheKey);
        this.#tokens.set(cacheKey, entry);
        while (this.#tokens.size > MAX_CACHED_SUBJECT_TOKENS) {
            const oldest = this.#tokens.keys().next().value;
            if (oldest === undefined) break;
            this.#tokens.delete(oldest);
        }
        return tokens.access_token;
    }

    async token(): Promise<string | undefined> {
        const active = this.resolveCaller();
        if (active === null) {
            return undefined;
        }
        const scope = this.#effectiveScope();
        const key = this.#cacheKey(active.subject, scope);
        const cached = this.#tokens.get(key);
        if (cached !== undefined && (cached.refreshAtMs === null || Date.now() < cached.refreshAtMs)) {
            return cached.accessToken;
        }
        const discovered = await this.#discover(this.#resourceMetadataUrl !== undefined, this.#fetchFn);
        if (discovered === null) {
            return undefined;
        }
        return this.#obtainToken(active, scope, discovered, this.#fetchFn);
    }

    async onUnauthorized(ctx: {
        response: Response;
        serverUrl: URL;
        fetchFn: FetchLike;
    }): Promise<void> {
        const active = this.resolveCaller();
        if (active === null) {
            throw new EmaExchangeError(
                "oauth-ema-failed",
                `MCP server '${this.#options.alias}' requires an OIDC ID token from an authenticated principal for enterprise-managed authorization.`,
                401,
            );
        }
        const priorScope = this.#effectiveScope();
        this.#tokens.delete(this.#cacheKey(active.subject, priorScope));

        if (ctx.response.headers.has("www-authenticate")) {
            const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(ctx.response);
            if (
                resourceMetadataUrl !== undefined &&
                resourceMetadataUrl.href !== this.#resourceMetadataUrl?.href
            ) {
                this.#resourceMetadataUrl = resourceMetadataUrl;
                this.#discovered = undefined;
            }
            if (this.#options.scope === undefined && scope !== undefined && scope.length > 0) {
                this.#challengeScope = scope;
            }
        }

        const nextScope = this.#effectiveScope();
        this.#tokens.delete(this.#cacheKey(active.subject, nextScope));
        const discovered = await this.#discover(true, ctx.fetchFn);
        if (discovered === null) {
            throw new EmaExchangeError(
                "oauth-ema-failed",
                `MCP server '${this.#options.alias}' did not advertise an OAuth token_endpoint for enterprise-managed authorization.`,
            );
        }
        await this.#obtainToken(active, nextScope, discovered, ctx.fetchFn);
    }
}
