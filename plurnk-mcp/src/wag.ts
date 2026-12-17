// {§mcp-wag} — Outbound Workload Authorization Grant (draft-carleton-workload-authz-grant)
// discovery, ES256 assertion signing, RFC 7523 token exchange, and per-(subject, scope) caching.
import { AsyncLocalStorage } from "node:async_hooks";
import {
    assertSecureTokenEndpoint,
    buildDiscoveryUrls,
    checkResourceAllowed,
    discoverOAuthProtectedResourceMetadata,
    extractWWWAuthenticateParams,
    resourceUrlFromServerUrl,
    type AuthProvider,
    type FetchLike,
} from "@modelcontextprotocol/client";
import { isRecord, type WorkloadIdentityFace } from "@plurnk/plurnk-contracts";

export interface McpCallerIdentity {
    readonly workloadSubject?: string;
    readonly principalSubject?: string;
    readonly principalIdToken?: string;
}

const wagCallerStorage = new AsyncLocalStorage<McpCallerIdentity>();

export const runWithMcpCaller = <T>(
    caller: McpCallerIdentity,
    fn: () => Promise<T>,
): Promise<T> => {
    const hasAny =
        (caller.workloadSubject !== undefined && caller.workloadSubject.length > 0) ||
        (caller.principalSubject !== undefined && caller.principalSubject.length > 0) ||
        (caller.principalIdToken !== undefined && caller.principalIdToken.length > 0);
    if (!hasAny) return fn();
    return wagCallerStorage.run(caller, fn);
};

export const currentMcpCaller = (): McpCallerIdentity | undefined =>
    wagCallerStorage.getStore();

export const runWithWagCaller = <T>(
    subject: string | undefined,
    fn: () => Promise<T>,
): Promise<T> => {
    const existing = wagCallerStorage.getStore();
    if (subject === undefined || subject.length === 0) return fn();
    return wagCallerStorage.run({ ...existing, workloadSubject: subject }, fn);
};

export const currentWagCallerSubject = (): string | undefined =>
    wagCallerStorage.getStore()?.workloadSubject;

const trimTrailingSlashes = (value: string): string => value.replace(/\/+$/u, "");

export class WagExchangeError extends Error {
    readonly code: string;
    readonly status?: number;

    constructor(code: string, message: string, status?: number, cause?: unknown) {
        super(message, cause === undefined ? undefined : { cause });
        this.name = "WagExchangeError";
        this.code = code;
        this.status = status;
    }
}

export interface WagAuthProviderOptions {
    readonly alias: string;
    readonly serverUrl: string;
    readonly scope?: string;
    readonly expectedIssuer?: string;
    readonly audience?: string;
    readonly defaultSubject: string;
    readonly getWorkloadIdentity: () => WorkloadIdentityFace | null;
}

interface WagAsMetadata {
    readonly issuer: string;
    readonly tokenEndpoint: string;
    readonly supportsJwtBearer: boolean;
}

const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";

const fetchWagAsMetadata = async (
    authorizationServerUrl: string,
    fetchFn: FetchLike,
): Promise<WagAsMetadata | null> => {
    const expectedClean = trimTrailingSlashes(authorizationServerUrl);
    for (const { url: endpointUrl } of buildDiscoveryUrls(authorizationServerUrl)) {
        const response = await fetchFn(endpointUrl, {
            headers: { accept: "application/json" },
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            if (response.status < 500 || response.status === 502) continue;
            throw new WagExchangeError(
                "oauth-wag-failed",
                `HTTP ${response.status} loading authorization server metadata from ${endpointUrl.href}.`,
                response.status,
            );
        }
        const raw: unknown = await response.json().catch(() => null);
        if (!isRecord(raw) || typeof raw.issuer !== "string" || raw.issuer.length === 0) {
            continue;
        }
        const discoveredIssuer = trimTrailingSlashes(raw.issuer);
        if (discoveredIssuer !== expectedClean) {
            throw new WagExchangeError(
                "oauth-wag-failed",
                `Authorization server metadata issuer '${discoveredIssuer}' does not match '${expectedClean}'.`,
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
interface DiscoveredWagEndpoint {
    readonly issuer: string;
    readonly tokenEndpoint: URL;
    readonly resourceUrl: string;
}

interface CachedWagToken {
    readonly accessToken: string;
    readonly refreshAtMs: number;
}

const REFRESH_SKEW_MS = 15_000;
const MAX_CACHED_SUBJECT_TOKENS = 256;

export class WagAuthProvider implements AuthProvider {
    readonly #options: WagAuthProviderOptions;
    #fetchFn: FetchLike = fetch;
    #resourceMetadataUrl: URL | undefined;
    #challengeScope: string | undefined;
    #discovered: DiscoveredWagEndpoint | undefined;
    #discoveryInFlight: Promise<DiscoveredWagEndpoint | null> | undefined;
    readonly #tokens = new Map<string, CachedWagToken>();
    readonly #exchanges = new Map<string, Promise<string>>();

    constructor(options: WagAuthProviderOptions) {
        this.#options = options;
    }

    get defaultSubject(): string {
        return this.#options.defaultSubject;
    }

    bindFetch(fetchFn: FetchLike): void {
        this.#fetchFn = fetchFn;
    }

    activeSubject(): string {
        return currentWagCallerSubject() ?? this.#options.defaultSubject;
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

    async #discover(requireEndpoint: boolean, fetchFn: FetchLike): Promise<DiscoveredWagEndpoint | null> {
        if (this.#discovered !== undefined) {
            return this.#discovered;
        }
        if (!requireEndpoint && this.#discoveryInFlight !== undefined) {
            return this.#discoveryInFlight;
        }
        const run = (async (): Promise<DiscoveredWagEndpoint | null> => {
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

            let chosen: WagAsMetadata | null = null;
            let fallbackWithEndpoint: WagAsMetadata | null = null;
            let sawMismatchedIssuer: string | null = null;

            for (const candidateUrl of candidateAsUrls) {
                const candidateClean = trimTrailingSlashes(candidateUrl);
                if (expectedClean !== undefined && candidateClean !== expectedClean) {
                    sawMismatchedIssuer ??= candidateClean;
                    continue;
                }
                const meta = await fetchWagAsMetadata(candidateUrl, fetchFn);
                if (meta === null) continue;
                if (meta.supportsJwtBearer) {
                    chosen = meta;
                    break;
                }
                fallbackWithEndpoint ??= meta;
            }
            chosen ??= fallbackWithEndpoint;

            if (chosen === null) {
                if (expectedClean !== undefined && sawMismatchedIssuer !== null) {
                    throw new WagExchangeError(
                        "oauth-wag-failed",
                        `MCP server '${this.#options.alias}' authorization server issuer '${sawMismatchedIssuer}' does not match configured issuer '${this.#options.expectedIssuer}'.`,
                    );
                }
                if (!requireEndpoint) {
                    return null;
                }
                throw new WagExchangeError(
                    "oauth-wag-failed",
                    `MCP server '${this.#options.alias}' did not advertise an OAuth token_endpoint for workload authorization.`,
                );
            }
            const tokenEndpoint = assertSecureTokenEndpoint(chosen.tokenEndpoint);
            let resourceUrl: string;
            if (resourceMetadata?.resource !== undefined && resourceMetadata.resource.length > 0) {
                if (
                    !checkResourceAllowed({
                        requestedResource: this.#options.serverUrl,
                        configuredResource: resourceMetadata.resource,
                    })
                ) {
                    throw new WagExchangeError(
                        "oauth-wag-failed",
                        `MCP server '${this.#options.alias}' protected resource metadata '${resourceMetadata.resource}' does not match '${this.#options.serverUrl}'.`,
                    );
                }
                resourceUrl = resourceMetadata.resource;
            } else {
                resourceUrl = resourceUrlFromServerUrl(this.#options.serverUrl).href;
            }
            const resolved: DiscoveredWagEndpoint = {
                issuer: chosen.issuer,
                tokenEndpoint,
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
        subject: string,
        scope: string | undefined,
        discovered: DiscoveredWagEndpoint,
        fetchFn: FetchLike,
    ): Promise<string> {
        const key = this.#cacheKey(subject, scope);
        const existingExchange = this.#exchanges.get(key);
        if (existingExchange !== undefined) {
            return existingExchange;
        }
        const pending = this.#exchange(subject, scope, discovered, fetchFn, key).finally(() => {
            if (this.#exchanges.get(key) === pending) {
                this.#exchanges.delete(key);
            }
        });
        this.#exchanges.set(key, pending);
        return pending;
    }

    async #exchange(
        subject: string,
        scope: string | undefined,
        discovered: DiscoveredWagEndpoint,
        fetchFn: FetchLike,
        cacheKey: string,
    ): Promise<string> {
        const workloadIdentity = this.#options.getWorkloadIdentity();
        if (workloadIdentity === null) {
            throw new WagExchangeError(
                "oauth-wag-failed",
                `MCP server '${this.#options.alias}' requires daemon workload identity authority for WAG authentication.`,
            );
        }
        const audience = this.#options.audience ?? discovered.issuer;
        const signed = await workloadIdentity.signGrant({
            subject,
            audience,
            ...(scope === undefined ? {} : { scope }),
        });

        const params = new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: signed.assertion,
            resource: discovered.resourceUrl,
        });
        if (scope !== undefined && scope.length > 0) {
            params.set("scope", scope);
        }

        const response = await fetchFn(discovered.tokenEndpoint, {
            method: "POST",
            headers: {
                "content-type": "application/x-www-form-urlencoded",
                accept: "application/json",
            },
            body: params.toString(),
        });

        let payload: unknown = null;
        try {
            payload = await response.json();
        } catch {
            payload = null;
        }

        if (!response.ok) {
            const oauthCode =
                isRecord(payload) && typeof payload.error === "string" && payload.error.length > 0
                    ? payload.error
                    : null;
            const oauthDescription =
                isRecord(payload) &&
                typeof payload.error_description === "string" &&
                payload.error_description.length > 0
                    ? payload.error_description.slice(0, 160)
                    : null;
            const reason =
                oauthCode !== null
                    ? `${oauthCode}${oauthDescription !== null ? `: ${oauthDescription}` : ""}`
                    : `HTTP ${response.status}`;
            throw new WagExchangeError(
                "oauth-wag-failed",
                `MCP server '${this.#options.alias}' rejected the workload authorization grant (${reason}).`,
                response.status,
            );
        }

        if (!isRecord(payload) || typeof payload.access_token !== "string" || payload.access_token.length === 0) {
            throw new WagExchangeError(
                "oauth-wag-failed",
                `MCP server '${this.#options.alias}' token endpoint returned an invalid access token response.`,
            );
        }

        if (
            typeof payload.expires_in === "number" &&
            Number.isFinite(payload.expires_in) &&
            payload.expires_in > 0
        ) {
            const ttlMs = payload.expires_in * 1000;
            const skewMs = Math.min(REFRESH_SKEW_MS, Math.floor(ttlMs / 2));
            const entry: CachedWagToken = {
                accessToken: payload.access_token,
                refreshAtMs: Date.now() + Math.max(0, ttlMs - skewMs),
            };
            this.#tokens.delete(cacheKey);
            this.#tokens.set(cacheKey, entry);
            while (this.#tokens.size > MAX_CACHED_SUBJECT_TOKENS) {
                const oldest = this.#tokens.keys().next().value;
                if (oldest === undefined) break;
                this.#tokens.delete(oldest);
            }
        }
        return payload.access_token;
    }

    async token(): Promise<string | undefined> {
        const subject = this.activeSubject();
        const scope = this.#effectiveScope();
        const key = this.#cacheKey(subject, scope);
        const cached = this.#tokens.get(key);
        if (cached !== undefined && Date.now() < cached.refreshAtMs) {
            return cached.accessToken;
        }
        const discovered = await this.#discover(this.#resourceMetadataUrl !== undefined, this.#fetchFn);
        if (discovered === null) {
            return undefined;
        }
        return this.#obtainToken(subject, scope, discovered, this.#fetchFn);
    }

    async onUnauthorized(ctx: {
        response: Response;
        serverUrl: URL;
        fetchFn: FetchLike;
    }): Promise<void> {
        const subject = this.activeSubject();
        const priorScope = this.#effectiveScope();
        this.#tokens.delete(this.#cacheKey(subject, priorScope));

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
        this.#tokens.delete(this.#cacheKey(subject, nextScope));
        const discovered = await this.#discover(true, ctx.fetchFn);
        if (discovered === null) {
            throw new WagExchangeError(
                "oauth-wag-failed",
                `MCP server '${this.#options.alias}' did not advertise an OAuth token_endpoint for workload authorization.`,
            );
        }
        await this.#obtainToken(subject, nextScope, discovered, ctx.fetchFn);
    }
}
