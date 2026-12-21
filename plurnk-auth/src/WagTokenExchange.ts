import {
    evaluatePrincipalCapabilities,
    isLoopbackHost,
    isRecord,
    satisfiesCapabilityScope,
} from "@plurnk/plurnk-contracts";
import {
    createRemoteJWKSet,
    customFetch,
    decodeJwt,
    decodeProtectedHeader,
    jwtVerify,
    type RemoteJWKSet,
} from "jose";
import type { TrustedWagIssuer } from "./config.ts";
import {
    extractActorClaimLocale,
    extractActorClaimPicture,
    extractActorClaimZoneinfo,
} from "./OidcVerifier.ts";
import type WagIdentity from "./WagIdentity.ts";

export type WagTokenExchangeOutcome =
    | {
          readonly status: 200;
          readonly body: {
              readonly access_token: string;
              readonly token_type: "Bearer";
              readonly expires_in: number;
              readonly scope: string;
          };
      }
    | {
          readonly status: 400 | 401;
          readonly body: {
              readonly error:
                  | "invalid_request"
                  | "invalid_client"
                  | "invalid_grant"
                  | "invalid_scope"
                  | "invalid_target"
                  | "unsupported_grant_type";
              readonly error_description: string;
          };
      };

const JWT_BEARER_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const WAG_ALLOWED_ALGS = ["ES256", "ES384", "ES512", "RS256", "PS256", "EdDSA"];
const MAX_REPLAY_ENTRIES = 16_384;

const stripTrailingSlashes = (value: string): string => value.replace(/\/+$/u, "");

const isWagTyp = (typ: string | undefined): boolean => {
    if (typ === undefined) return false;
    const lower = typ.trim().toLowerCase();
    return lower === "oauth-wag+jwt" || lower === "application/oauth-wag+jwt";
};

const isIdJagTyp = (typ: string | undefined): boolean => {
    if (typ === undefined) return false;
    const lower = typ.trim().toLowerCase();
    return lower === "oauth-id-jag+jwt" || lower === "application/oauth-id-jag+jwt";
};

const isAllowedJwksUrl = (jwksUri: string, issuerUrl: URL): boolean => {
    let parsed: URL;
    try {
        parsed = new URL(jwksUri);
    } catch {
        return false;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.hash.length > 0) return false;
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:" && issuerUrl.protocol === "http:" && isLoopbackHost(parsed.hostname);
};

const discoveryMetadataUrls = (issuer: string): readonly string[] => {
    const parsed = new URL(issuer);
    const base = stripTrailingSlashes(issuer);
    const pathname = stripTrailingSlashes(parsed.pathname);
    const rfc8414 = `${parsed.origin}/.well-known/oauth-authorization-server${pathname}`;
    return [
        ...new Set([
            `${base}/.well-known/openid-configuration`,
            rfc8414,
            ...(pathname.length > 0 ? [`${base}/.well-known/oauth-authorization-server`] : []),
        ]),
    ];
};

// {§auth-wag} — RFC 7523 `jwt-bearer` token exchange for `draft-carleton-workload-authz-grant` (`typ: "oauth-wag+jwt"`).
export default class WagTokenExchange {
    readonly #trustedByIssuer: ReadonlyMap<string, TrustedWagIssuer>;
    readonly #identity: WagIdentity;
    readonly #ttlSeconds: number;
    readonly #allowLocalOperator: boolean;
    readonly #fetch: typeof globalThis.fetch;
    readonly #jwksByIssuer = new Map<string, Promise<RemoteJWKSet>>();
    readonly #redeemedJti = new Map<string, number>();

    constructor(options: {
        readonly trustedIssuers: readonly TrustedWagIssuer[];
        readonly identity: WagIdentity;
        readonly ttlSeconds: number;
        readonly allowLocalOperator?: boolean;
        readonly fetch?: typeof globalThis.fetch;
    }) {
        this.#trustedByIssuer = new Map(
            options.trustedIssuers.map((entry) => [stripTrailingSlashes(entry.issuer), entry]),
        );
        this.#identity = options.identity;
        this.#ttlSeconds = options.ttlSeconds;
        this.#allowLocalOperator = options.allowLocalOperator === true;
        this.#fetch = options.fetch ?? globalThis.fetch;
    }

    async #discoverRemoteJwks(issuer: string): Promise<RemoteJWKSet> {
        const issuerUrl = new URL(issuer);
        const normalizedIssuer = stripTrailingSlashes(issuer);
        for (const metadataUrl of discoveryMetadataUrls(issuer)) {
            let response: Response;
            try {
                response = await this.#fetch(metadataUrl, {
                    method: "GET",
                    headers: { accept: "application/json" },
                    redirect: "manual",
                });
            } catch {
                continue;
            }
            if (!response.ok) continue;
            let doc: unknown;
            try {
                doc = await response.json();
            } catch {
                continue;
            }
            if (!isRecord(doc)) continue;
            if (typeof doc.issuer !== "string" || stripTrailingSlashes(doc.issuer) !== normalizedIssuer) continue;
            if (typeof doc.jwks_uri !== "string" || !isAllowedJwksUrl(doc.jwks_uri, issuerUrl)) continue;
            return createRemoteJWKSet(new URL(doc.jwks_uri), {
                [customFetch]: (url, init) => this.#fetch(url, init),
            });
        }

        // Direct `<issuer>/.well-known/jwks.json` discovery for workload platforms publishing JWKS directly.
        const directJwksUrl = `${normalizedIssuer}/.well-known/jwks.json`;
        if (isAllowedJwksUrl(directJwksUrl, issuerUrl)) {
            try {
                const probe = await this.#fetch(directJwksUrl, {
                    method: "GET",
                    headers: { accept: "application/json" },
                    redirect: "manual",
                });
                if (probe.ok) {
                    const doc: unknown = await probe.json().catch(() => null);
                    if (isRecord(doc) && Array.isArray(doc.keys)) {
                        return createRemoteJWKSet(new URL(directJwksUrl), {
                            [customFetch]: (url, init) => this.#fetch(url, init),
                        });
                    }
                }
            } catch {
                // Fall through to error below.
            }
        }
        throw new Error(`Failed to discover JWKS for WAG issuer ${issuer}.`);
    }

    #jwksForIssuer(issuer: string): Promise<RemoteJWKSet> {
        const existing = this.#jwksByIssuer.get(issuer);
        if (existing !== undefined) return existing;
        const pending = this.#discoverRemoteJwks(issuer).catch((error: unknown) => {
            if (this.#jwksByIssuer.get(issuer) === pending) {
                this.#jwksByIssuer.delete(issuer);
            }
            throw error;
        });
        this.#jwksByIssuer.set(issuer, pending);
        return pending;
    }

    #evictExpiredReplayEntries(nowMs: number): void {
        for (const [key, expMs] of this.#redeemedJti) {
            if (expMs <= nowMs) {
                this.#redeemedJti.delete(key);
            }
        }
        while (this.#redeemedJti.size >= MAX_REPLAY_ENTRIES) {
            const oldest = this.#redeemedJti.keys().next();
            if (oldest.done) break;
            this.#redeemedJti.delete(oldest.value);
        }
    }

    async #exchangeLocalOperator(
        assertion: string,
        params: URLSearchParams,
        cleanOrigin: string,
        cleanWorkloadIssuer: string,
    ): Promise<WagTokenExchangeOutcome> {
        const allowedIssuers = [
            cleanOrigin,
            `${cleanOrigin}/`,
            ...(cleanWorkloadIssuer.length > 0 && cleanWorkloadIssuer !== cleanOrigin
                ? [cleanWorkloadIssuer, `${cleanWorkloadIssuer}/`]
                : []),
        ];
        const allowedAudiences = [cleanOrigin, `${cleanOrigin}/`, `${cleanOrigin}/auth/token`];
        const verified = await this.#identity.verifyLocalOperatorGrant(assertion, {
            allowedIssuers,
            allowedAudiences,
            maxTokenAgeSeconds: this.#ttlSeconds,
        });
        if (verified === null) {
            return {
                status: 400,
                body: { error: "invalid_grant", error_description: "Assertion verification failed." },
            };
        }

        const nowMs = Date.now();
        this.#evictExpiredReplayEntries(nowMs);
        const replayKey = `${verified.issuer}\0${verified.jti}`;
        if (this.#redeemedJti.has(replayKey)) {
            return {
                status: 400,
                body: { error: "invalid_grant", error_description: "Workload assertion jti has already been redeemed." },
            };
        }

        const formScope = params.get("scope")?.trim() ?? "";
        const assertionScope = verified.scope ?? "";
        const assertionTokens =
            assertionScope.length > 0
                ? [...new Set(assertionScope.split(/\s+/u).filter((s) => s.length > 0))]
                : [];
        const assertionEval =
            assertionTokens.length > 0
                ? evaluatePrincipalCapabilities(assertionTokens, { scopesSupported: ["acp"] })
                : undefined;
        if (assertionEval !== undefined && !assertionEval.ok) {
            return {
                status: 400,
                body: { error: "invalid_scope", error_description: "Requested scope is malformed or lacks a recognized capability." },
            };
        }

        let grantedScopes: readonly string[];
        if (formScope.length === 0 && assertionTokens.length === 0) {
            grantedScopes = ["acp"];
        } else if (formScope.length === 0) {
            grantedScopes = assertionTokens;
        } else {
            const requestedTokens = [...new Set(formScope.split(/\s+/u).filter((s) => s.length > 0))];
            const reqEval = evaluatePrincipalCapabilities(requestedTokens, { scopesSupported: ["acp"] });
            if (!reqEval.ok) {
                return {
                    status: 400,
                    body: { error: "invalid_scope", error_description: "Requested scope is malformed or lacks a recognized capability." },
                };
            }
            if (assertionEval !== undefined && assertionEval.ok) {
                const withinAssertion = requestedTokens.every(
                    (token) =>
                        assertionTokens.includes(token) ||
                        satisfiesCapabilityScope(assertionEval.capabilities, token),
                );
                if (!withinAssertion) {
                    return {
                        status: 400,
                        body: { error: "invalid_scope", error_description: "Requested scope exceeds the signed assertion scope." },
                    };
                }
            }
            grantedScopes = requestedTokens;
        }

        this.#redeemedJti.set(replayKey, Math.max(nowMs + 60_000, verified.exp * 1000 + 60_000));

        const minted = await this.#identity.mintAccessToken({
            issuer: cleanOrigin,
            subject: "operator",
            scopes: grantedScopes,
            ...(verified.nickname !== undefined ? { nickname: verified.nickname } : {}),
            ...(verified.name !== undefined ? { name: verified.name } : {}),
            ...(verified.picture !== undefined ? { picture: verified.picture } : {}),
            ...(verified.locale !== undefined ? { locale: verified.locale } : {}),
            ...(verified.zoneinfo !== undefined ? { zoneinfo: verified.zoneinfo } : {}),
            ttlSeconds: this.#ttlSeconds,
        });

        return {
            status: 200,
            body: {
                access_token: minted.accessToken,
                token_type: "Bearer",
                expires_in: minted.expiresIn,
                scope: grantedScopes.join(" "),
            },
        };
    }

    async exchange(
        formBody: string,
        resourceOrigin: string,
        authorizationHeader?: string,
        localWorkloadIssuer?: string,
    ): Promise<WagTokenExchangeOutcome> {
        const cleanOrigin = stripTrailingSlashes(resourceOrigin);
        const params = new URLSearchParams(formBody);
        let authenticatingClientId: string | undefined;
        if (authorizationHeader !== undefined && authorizationHeader.trim().length > 0) {
            const trimmedAuth = authorizationHeader.trim();
            if (!trimmedAuth.startsWith("Basic ")) {
                return {
                    status: 401,
                    body: { error: "invalid_client", error_description: "Unsupported Authorization header scheme on token endpoint." },
                };
            }
            let basicClientId: string;
            try {
                const decoded = Buffer.from(trimmedAuth.slice(6).trim(), "base64").toString("utf8");
                const colon = decoded.indexOf(":");
                if (colon === -1) {
                    return {
                        status: 401,
                        body: { error: "invalid_client", error_description: "Malformed HTTP Basic client credentials." },
                    };
                }
                basicClientId = decodeURIComponent(decoded.slice(0, colon)).trim();
            } catch {
                return {
                    status: 401,
                    body: { error: "invalid_client", error_description: "Malformed HTTP Basic client credentials." },
                };
            }
            const bodyClientId = params.get("client_id")?.trim();
            if (bodyClientId !== undefined && bodyClientId.length > 0 && bodyClientId !== basicClientId) {
                return {
                    status: 400,
                    body: { error: "invalid_request", error_description: "Conflicting client_id between Basic Authorization header and request body." },
                };
            }
            authenticatingClientId = basicClientId;
        } else {
            const bodyClientId = params.get("client_id")?.trim();
            if (bodyClientId !== undefined && bodyClientId.length > 0) {
                authenticatingClientId = bodyClientId;
            }
        }
        const grantType = params.get("grant_type")?.trim() ?? "";
        if (grantType.length === 0) {
            return {
                status: 400,
                body: { error: "invalid_request", error_description: "Missing required grant_type parameter." },
            };
        }
        if (grantType !== JWT_BEARER_GRANT_TYPE) {
            return {
                status: 400,
                body: { error: "unsupported_grant_type", error_description: `Only '${JWT_BEARER_GRANT_TYPE}' is supported.` },
            };
        }

        const assertion = params.get("assertion")?.trim() ?? "";
        if (assertion.length === 0) {
            return {
                status: 400,
                body: { error: "invalid_request", error_description: "Missing required assertion parameter." },
            };
        }

        const resource = params.get("resource")?.trim();
        if (resource !== null && resource !== undefined && resource.length > 0) {
            const normalizedResource = stripTrailingSlashes(resource);
            if (normalizedResource !== cleanOrigin && !normalizedResource.startsWith(`${cleanOrigin}/`)) {
                return {
                    status: 400,
                    body: { error: "invalid_target", error_description: `Requested resource '${resource}' is not served by '${cleanOrigin}'.` },
                };
            }
        }

        let unverifiedIssuer: string;
        let unverifiedSub: string;
        let headerTyp: string | undefined;
        try {
            const header = decodeProtectedHeader(assertion);
            headerTyp = header.typ;
            if (!isWagTyp(header.typ) && !isIdJagTyp(header.typ)) {
                return {
                    status: 400,
                    body: {
                        error: "invalid_grant",
                        error_description: "Assertion JOSE header 'typ' must be 'oauth-wag+jwt' or 'oauth-id-jag+jwt'.",
                    },
                };
            }
            const unverifiedPayload = decodeJwt(assertion);
            unverifiedIssuer = typeof unverifiedPayload.iss === "string" ? stripTrailingSlashes(unverifiedPayload.iss.trim()) : "";
            unverifiedSub = typeof unverifiedPayload.sub === "string" ? unverifiedPayload.sub.trim() : "";
        } catch {
            return {
                status: 400,
                body: { error: "invalid_grant", error_description: "Malformed assertion JWT." },
            };
        }

        const cleanWorkloadIssuer =
            localWorkloadIssuer !== undefined ? stripTrailingSlashes(localWorkloadIssuer.trim()) : "";
        const isLocalOperatorIssuer =
            unverifiedIssuer.length > 0 &&
            (unverifiedIssuer === cleanOrigin ||
                (cleanWorkloadIssuer.length > 0 && unverifiedIssuer === cleanWorkloadIssuer));
        if (this.#allowLocalOperator && isWagTyp(headerTyp) && unverifiedSub === "operator" && isLocalOperatorIssuer) {
            return await this.#exchangeLocalOperator(assertion, params, cleanOrigin, cleanWorkloadIssuer);
        }

        const trusted = this.#trustedByIssuer.get(unverifiedIssuer);
        if (trusted === undefined) {
            return {
                status: 400,
                body: { error: "invalid_grant", error_description: "Assertion issuer is not a trusted platform or identity provider." },
            };
        }

        let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
        let protectedHeader: Awaited<ReturnType<typeof jwtVerify>>["protectedHeader"];
        try {
            const jwks = await this.#jwksForIssuer(trusted.issuer);
            ({ payload, protectedHeader } = await jwtVerify(assertion, jwks, {
                algorithms: WAG_ALLOWED_ALGS,
                issuer: [trusted.issuer, `${trusted.issuer}/`],
                audience: [cleanOrigin, `${cleanOrigin}/`, `${cleanOrigin}/auth/token`],
                maxTokenAge: `${this.#ttlSeconds}s`,
                requiredClaims: ["iss", "sub", "aud", "exp", "iat", "jti"],
            }));
        } catch {
            return {
                status: 400,
                body: { error: "invalid_grant", error_description: "Assertion verification failed." },
            };
        }

        const idJag = isIdJagTyp(protectedHeader.typ);
        if (!isWagTyp(protectedHeader.typ) && !idJag) {
            return {
                status: 400,
                body: {
                    error: "invalid_grant",
                    error_description: "Assertion JOSE header 'typ' must be 'oauth-wag+jwt' or 'oauth-id-jag+jwt'.",
                },
            };
        }

        if (idJag) {
            const claimResource = typeof payload.resource === "string" ? payload.resource.trim() : "";
            if (claimResource.length === 0) {
                return {
                    status: 400,
                    body: { error: "invalid_grant", error_description: "ID-JAG assertion is missing required resource claim." },
                };
            }
            const normalizedClaimResource = stripTrailingSlashes(claimResource);
            if (normalizedClaimResource !== cleanOrigin && !normalizedClaimResource.startsWith(`${cleanOrigin}/`)) {
                return {
                    status: 400,
                    body: { error: "invalid_target", error_description: `ID-JAG resource '${claimResource}' is not served by '${cleanOrigin}'.` },
                };
            }
            const claimClientId = typeof payload.client_id === "string" ? payload.client_id.trim() : "";
            if (claimClientId.length === 0) {
                return {
                    status: 400,
                    body: { error: "invalid_grant", error_description: "ID-JAG assertion is missing required client_id claim." },
                };
            }
            if (authenticatingClientId === undefined || authenticatingClientId !== claimClientId) {
                return {
                    status: 400,
                    body: { error: "invalid_grant", error_description: "ID-JAG client_id does not match authenticating client." },
                };
            }
        }

        const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
        const jti = typeof payload.jti === "string" ? payload.jti.trim() : "";
        const expSec = typeof payload.exp === "number" ? payload.exp : 0;
        if (sub.length === 0 || jti.length === 0 || expSec <= 0) {
            return {
                status: 400,
                body: { error: "invalid_grant", error_description: "Workload assertion is missing required sub, jti, or exp claims." },
            };
        }

        const nowMs = Date.now();
        this.#evictExpiredReplayEntries(nowMs);
        const replayKey = `${trusted.issuer}\0${jti}`;
        if (this.#redeemedJti.has(replayKey)) {
            return {
                status: 400,
                body: { error: "invalid_grant", error_description: "Workload assertion jti has already been redeemed." },
            };
        }

        const ceilingEval = evaluatePrincipalCapabilities(trusted.scopes);
        if (!ceilingEval.ok) {
            return {
                status: 400,
                body: { error: "invalid_scope", error_description: "Trusted issuer capability ceiling is invalid." },
            };
        }

        const rawRequestedScope = params.get("scope")?.trim() ?? (typeof payload.scope === "string" ? payload.scope.trim() : "");
        let grantedScopes: readonly string[];
        if (rawRequestedScope.length === 0) {
            grantedScopes = trusted.scopes;
        } else {
            const requestedTokens = [...new Set(rawRequestedScope.split(/\s+/u).filter((s) => s.length > 0))];
            const reqEval = evaluatePrincipalCapabilities(requestedTokens, { scopesSupported: trusted.scopes });
            if (!reqEval.ok) {
                return {
                    status: 400,
                    body: { error: "invalid_scope", error_description: "Requested scope is malformed or lacks a recognized capability." },
                };
            }
            const withinCeiling = requestedTokens.every(
                (token) =>
                    trusted.scopes.includes(token) ||
                    satisfiesCapabilityScope(ceilingEval.capabilities, token),
            );
            if (!withinCeiling) {
                return {
                    status: 400,
                    body: { error: "invalid_scope", error_description: "Requested scope exceeds the trusted workload platform's capability ceiling." },
                };
            }
            grantedScopes = requestedTokens;
        }

        // Record single-use `jti` only once grant parameters succeed, bounded by `exp` (+60s clock skew cushion).
        this.#redeemedJti.set(replayKey, Math.max(nowMs + 60_000, expSec * 1000 + 60_000));

        const nickname = typeof payload.nickname === "string" && payload.nickname.trim().length > 0
            ? payload.nickname.trim()
            : undefined;
        const name = typeof payload.name === "string" && payload.name.trim().length > 0
            ? payload.name.trim()
            : undefined;
        const picture = extractActorClaimPicture(payload.picture);
        const locale = extractActorClaimLocale(payload.locale);
        const zoneinfo = extractActorClaimZoneinfo(payload.zoneinfo);
        const minted = await this.#identity.mintAccessToken({
            issuer: cleanOrigin,
            subject: sub,
            scopes: grantedScopes,
            ...(nickname === undefined ? {} : { nickname }),
            ...(name === undefined ? {} : { name }),
            ...(picture === undefined ? {} : { picture }),
            ...(locale === undefined ? {} : { locale }),
            ...(zoneinfo === undefined ? {} : { zoneinfo }),
            ttlSeconds: this.#ttlSeconds,
        });

        return {
            status: 200,
            body: {
                access_token: minted.accessToken,
                token_type: "Bearer",
                expires_in: minted.expiresIn,
                scope: grantedScopes.join(" "),
            },
        };
    }
}
