// {§client-oauth-pkce} Browser/Node-neutral OAuth 2.1 / OIDC discovery, Web Crypto PKCE S256,
// JWT expiry inspection, cross-tab Web Locks single-flight refresh, and shared browser grant coordination.
import { isLoopbackHost, isRecord } from "@plurnk/plurnk-contracts";

export const OIDC_GRANT_STORAGE_KEY = "plurnk_oidc_grant";
export const OIDC_PKCE_STORAGE_KEY = "plurnk_oidc_pkce";
export const OIDC_REFRESH_LOCK_PREFIX = "plurnk:oauth:refresh:";
export const OIDC_BROADCAST_CHANNEL = "plurnk_oidc_grant";

const EXPIRY_LEAD = 1_000;
const OAUTH_TIMEOUT_MS = 10_000;
const VERIFIER_OCTETS = 32;
const PUBLIC_CLIENT_ID = "plurnk-web";
const PUBLIC_SCOPES: readonly string[] = Object.freeze(["openid", "profile", "email"]);

export interface ProtectedResourceMetadata {
    readonly resource: string;
    readonly authorizationServers: readonly string[];
    readonly scopesSupported?: readonly string[];
    readonly clientId?: string;
    readonly redirectUri?: string;
}

export interface AuthorizationServerMetadata {
    readonly issuer: string;
    readonly authorizationEndpoint: string;
    readonly tokenEndpoint: string;
    readonly registrationEndpoint?: string;
    readonly revocationEndpoint?: string;
    readonly codeChallengeMethodsSupported?: readonly string[];
}

export interface PkcePair {
    readonly codeVerifier: string;
    readonly codeChallenge: string;
    readonly codeChallengeMethod: "S256";
}

export interface OAuthStoredGrant {
    readonly acpOrigin: string;
    readonly issuer: string;
    readonly clientId: string;
    readonly tokenEndpoint: string;
    readonly accessToken: string;
    readonly refreshToken?: string;
    readonly expiresAt?: number;
}

export interface OAuthPkceTransaction {
    readonly state: string;
    readonly verifier: string;
    readonly returnTo: string;
    readonly acpOrigin: string;
    readonly issuer: string;
    readonly clientId: string;
    readonly tokenEndpoint: string;
    readonly redirectUri: string;
    readonly createdAt: number;
}

export interface OAuthStorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

export interface OAuthSignalLockCoordinator {
    request<T>(name: string, callback: () => Promise<T>): Promise<T>;
    request<T>(
        name: string,
        options: { readonly signal?: AbortSignal },
        callback: () => Promise<T>,
    ): Promise<T>;
}

export type OAuthLockCoordinator =
    | { request<T>(name: string, callback: () => Promise<T>): Promise<T> }
    | OAuthSignalLockCoordinator;

export type OAuthUnauthorizedRecoveryResult =
    | { readonly status: "refreshed"; readonly accessToken: string }
    | { readonly status: "redirecting"; readonly authorizationUrl: string }
    | { readonly status: "signed-out" }
    | { readonly status: "unavailable" };

export type OAuthCallbackCompletionResult =
    | { readonly ok: true; readonly returnTo: string; readonly grant: OAuthStoredGrant }
    | { readonly ok: false; readonly message: string; readonly returnTo: string };

export interface BrowserOAuthClientOptions {
    readonly acpOrigin?: string | (() => string);
    readonly webOrigin?: string | (() => string);
    readonly clientId?: string;
    readonly scopes?: readonly string[];
    readonly localStorage?: OAuthStorageLike | null;
    readonly sessionStorage?: OAuthStorageLike | null;
    readonly locks?: OAuthLockCoordinator | null;
    readonly fetch?: typeof globalThis.fetch;
    readonly now?: () => number;
    readonly timeoutMs?: number;
}

const toBase64Url = (bytes: Uint8Array): string => {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/gu, "");
};

const fromBase64UrlToUtf8 = (segment: string): string | null => {
    try {
        const normalized = segment.replace(/-/gu, "+").replace(/_/gu, "/");
        const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        return null;
    }
};

/**
 * {§client-oauth-pkce} Permits `https:` origins and loopback `http:` origins (`127.0.0.1`, `localhost`, `::1`).
 */
export const isAllowedOAuthUrl = (rawUrl: string): boolean => {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.username.length > 0 || parsed.password.length > 0) return false;
        if (parsed.protocol === "https:") return true;
        return parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
    } catch {
        return false;
    }
};

/**
 * {§client-oauth-pkce} Extracts `resource_metadata="..."` from an RFC 9728 `WWW-Authenticate: Bearer` header.
 */
export const parseWwwAuthenticateResourceMetadata = (header: string | null | undefined): string | null => {
    if (typeof header !== "string" || header.length === 0) return null;
    const match = /\bresource_metadata="([^"]+)"/iu.exec(header);
    const candidate = match?.[1]?.trim() ?? "";
    return candidate.length > 0 && isAllowedOAuthUrl(candidate) ? candidate : null;
};

/**
 * {§client-oauth-pkce} Builds RFC 8414 §3 path-aware OAuth 2.0 Authorization Server Metadata and
 * OpenID Connect Discovery candidate URLs in priority order.
 */
export const buildAuthorizationServerMetadataUrls = (issuerUrl: string): readonly string[] => {
    const parsed = new URL(issuerUrl);
    if (!isAllowedOAuthUrl(parsed.href)) {
        throw new Error(`Authorization server issuer '${issuerUrl}' must use https:// or loopback http://.`);
    }
    const cleanPath = parsed.pathname.replace(/\/+$/u, "");
    const oauthUrl =
        cleanPath.length === 0
            ? `${parsed.origin}/.well-known/oauth-authorization-server`
            : `${parsed.origin}/.well-known/oauth-authorization-server${cleanPath}`;
    const oidcUrl =
        cleanPath.length === 0
            ? `${parsed.origin}/.well-known/openid-configuration`
            : `${parsed.origin}${cleanPath}/.well-known/openid-configuration`;
    return oauthUrl === oidcUrl ? [oauthUrl] : [oauthUrl, oidcUrl];
};

/**
 * {§client-oauth-pkce} Fetches and validates RFC 9728 Protected Resource Metadata.
 */
export const discoverProtectedResourceMetadata = async (
    originOrMetadataUrl: string,
    fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<ProtectedResourceMetadata> => {
    const parsed = new URL(originOrMetadataUrl);
    const metadataUrl = parsed.pathname.includes("/.well-known/")
        ? parsed.href
        : `${parsed.origin}/.well-known/oauth-protected-resource`;
    if (!isAllowedOAuthUrl(metadataUrl)) {
        throw new Error(`Protected resource metadata URL '${metadataUrl}' must use https:// or loopback http://.`);
    }
    const res = await fetchImpl(metadataUrl, { headers: { accept: "application/json" } });
    if (!res.ok) {
        throw new Error(`Protected resource metadata discovery failed with HTTP ${res.status}.`);
    }
    const body: unknown = await res.json();
    if (!isRecord(body) || typeof body.resource !== "string" || !Array.isArray(body.authorization_servers)) {
        throw new Error("Protected resource metadata is missing required 'resource' or 'authorization_servers'.");
    }
    const servers = body.authorization_servers.filter(
        (s): s is string => typeof s === "string" && isAllowedOAuthUrl(s),
    );
    if (servers.length === 0) {
        throw new Error("Protected resource metadata advertised no valid authorization_servers.");
    }
    const scopes = Array.isArray(body.scopes_supported)
        ? body.scopes_supported.filter((s): s is string => typeof s === "string" && s.length > 0)
        : undefined;
    return {
        resource: body.resource,
        authorizationServers: servers,
        ...(scopes === undefined ? {} : { scopesSupported: scopes }),
        ...(typeof body.client_id === "string" && body.client_id.length > 0 ? { clientId: body.client_id } : {}),
        ...(typeof body.redirect_uri === "string" && body.redirect_uri.length > 0 ? { redirectUri: body.redirect_uri } : {}),
    };
};

/**
 * {§client-oauth-pkce} Discovers and issuer-validates RFC 8414 / OIDC Authorization Server Metadata.
 */
export const discoverAuthorizationServerMetadata = async (
    issuerUrl: string,
    fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<AuthorizationServerMetadata> => {
    const urls = buildAuthorizationServerMetadataUrls(issuerUrl);
    const expectedIssuer = issuerUrl.replace(/\/+$/u, "");
    let lastError: Error | null = null;

    for (const url of urls) {
        try {
            const res = await fetchImpl(url, { headers: { accept: "application/json" } });
            if (!res.ok) {
                lastError = new Error(`Metadata endpoint '${url}' returned HTTP ${res.status}.`);
                continue;
            }
            const body: unknown = await res.json();
            if (
                !isRecord(body)
                || typeof body.issuer !== "string"
                || typeof body.authorization_endpoint !== "string"
                || typeof body.token_endpoint !== "string"
            ) {
                lastError = new Error(`Metadata at '${url}' is missing issuer, authorization_endpoint, or token_endpoint.`);
                continue;
            }
            if (body.issuer.replace(/\/+$/u, "") !== expectedIssuer) {
                throw new Error(`Authorization server issuer mismatch: expected '${issuerUrl}', got '${body.issuer}'.`);
            }
            if (!isAllowedOAuthUrl(body.authorization_endpoint) || !isAllowedOAuthUrl(body.token_endpoint)) {
                throw new Error("Authorization and token endpoints must use https:// or loopback http://.");
            }
            const methods = Array.isArray(body.code_challenge_methods_supported)
                ? body.code_challenge_methods_supported.filter((m): m is string => typeof m === "string")
                : undefined;
            if (methods !== undefined && methods.length > 0 && !methods.includes("S256")) {
                throw new Error("Authorization server does not support PKCE S256.");
            }
            return {
                issuer: body.issuer,
                authorizationEndpoint: body.authorization_endpoint,
                tokenEndpoint: body.token_endpoint,
                ...(typeof body.registration_endpoint === "string" && isAllowedOAuthUrl(body.registration_endpoint)
                    ? { registrationEndpoint: body.registration_endpoint }
                    : {}),
                ...(typeof body.revocation_endpoint === "string" && isAllowedOAuthUrl(body.revocation_endpoint)
                    ? { revocationEndpoint: body.revocation_endpoint }
                    : {}),
                ...(methods === undefined ? {} : { codeChallengeMethodsSupported: methods }),
            };
        } catch (cause) {
            const err = cause instanceof Error ? cause : new Error(String(cause));
            if (err.message.includes("issuer mismatch") || err.message.includes("PKCE S256") || err.message.includes("endpoints must use")) {
                throw err;
            }
            lastError = err;
        }
    }
    throw lastError ?? new Error(`Failed to discover authorization server metadata for '${issuerUrl}'.`);
};

/**
 * {§client-oauth-pkce} Generates an RFC 7636 S256 PKCE verifier and challenge using Web Crypto.
 */
export const generatePkcePair = async (): Promise<PkcePair> => {
    const random = new Uint8Array(32);
    globalThis.crypto.getRandomValues(random);
    const codeVerifier = toBase64Url(random);
    const digest = await globalThis.crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(codeVerifier),
    );
    return {
        codeVerifier,
        codeChallenge: toBase64Url(new Uint8Array(digest)),
        codeChallengeMethod: "S256",
    };
};

/**
 * {§client-oauth-pkce} Extracts the exact `exp` epoch-millisecond timestamp from a JWT access token,
 * or returns `null` for opaque tokens without fabricating a fallback TTL.
 */
export const parseJwtExpiresAt = (accessToken: string): number | null => {
    const parts = accessToken.split(".");
    if (parts.length !== 3 || parts[1].length === 0) return null;
    const json = fromBase64UrlToUtf8(parts[1]);
    if (json === null) return null;
    try {
        const payload: unknown = JSON.parse(json);
        if (!isRecord(payload) || typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= 0) {
            return null;
        }
        return Math.floor(payload.exp * 1000);
    } catch {
        return null;
    }
};

/**
 * {§client-oauth-pkce} Resolves token `expiresAt` in epoch ms from `expires_in` seconds (preserving
 * short-lived tokens `<= 10s` faithfully) or JWT `exp`, returning `undefined` when neither is present.
 */
export const resolveTokenExpiresAt = (
    expiresInSeconds: unknown,
    accessToken: string,
    nowMs = Date.now(),
): number | undefined => {
    const parsedSeconds = typeof expiresInSeconds === "number"
        ? expiresInSeconds
        : typeof expiresInSeconds === "string" && expiresInSeconds.trim().length > 0
            ? Number(expiresInSeconds)
            : Number.NaN;
    if (Number.isFinite(parsedSeconds) && parsedSeconds > 0) {
        return nowMs + Math.floor(parsedSeconds * 1000);
    }
    const jwtExp = parseJwtExpiresAt(accessToken);
    return jwtExp !== null ? jwtExp : undefined;
};

/**
 * {§client-oauth-pkce} Selects the bearer token from an OAuth 2.1 / OIDC token response:
 * prefers `access_token` when it is a 3-part JWT or `id_token` is absent, otherwise falls back to `id_token`.
 */
export const selectOAuthBearerToken = (payload: Readonly<Record<string, unknown>>): string | null => {
    const access = typeof payload.access_token === "string" && payload.access_token.trim().length > 0
        ? payload.access_token.trim()
        : null;
    const idToken = typeof payload.id_token === "string" && payload.id_token.trim().length > 0
        ? payload.id_token.trim()
        : null;
    if (access !== null && (access.split(".").length === 3 || idToken === null)) {
        return access;
    }
    return idToken;
};

/**
 * {§client-oauth-pkce} Restricts a post-login `returnTo` destination to an origin-relative path
 * on the current host (rejecting external origins, `//`, `/\`, `/auth/callback`, and `/auth/callback.js`).
 */
export const normalizeOAuthReturnTo = (raw: unknown): string => {
    if (typeof raw !== "string" || raw.trim().length === 0) return "/";
    const trimmed = raw.trim();
    if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) return "/";
    try {
        const parsed = new URL(trimmed, "http://plurnk.local");
        if (
            parsed.origin !== "http://plurnk.local"
            || parsed.pathname === "/auth/callback"
            || parsed.pathname.startsWith("/auth/callback/")
            || parsed.pathname === "/auth/callback.js"
        ) {
            return "/";
        }
        return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
        return "/";
    }
};

/**
 * {§client-oauth-pkce} Appends `?access_token=<token>` onto a URL for transports that cannot send
 * custom HTTP headers (such as browser `WebSocket` or `<img>`), returning `urlString` unchanged when empty.
 */
export const withOAuthAccessTokenQuery = (
    urlString: string,
    accessToken: string | null | undefined,
    baseOrigin = "http://127.0.0.1",
): string => {
    if (typeof accessToken !== "string" || accessToken.length === 0) return urlString;
    const url = new URL(urlString, baseOrigin);
    url.searchParams.set("access_token", accessToken);
    return url.href;
};

/**
 * {§client-oauth-pkce} Per-key single-flight coordinator so concurrent 401 retries share one
 * OAuth refresh-token exchange instead of racing and invalidating rotated grants.
 */
export class SingleFlightRefresh<T> {
    readonly #inFlight = new Map<string, Promise<T>>();

    run(key: string, operation: () => Promise<T>): Promise<T> {
        const existing = this.#inFlight.get(key);
        if (existing !== undefined) return existing;
        const promise = operation().finally(() => {
            if (this.#inFlight.get(key) === promise) {
                this.#inFlight.delete(key);
            }
        });
        this.#inFlight.set(key, promise);
        return promise;
    }

    has(key: string): boolean {
        return this.#inFlight.has(key);
    }
}

const isStorageLike = (value: unknown): value is OAuthStorageLike =>
    isRecord(value)
    && typeof value.getItem === "function"
    && typeof value.setItem === "function"
    && typeof value.removeItem === "function";

const isLockCoordinator = (value: unknown): value is OAuthLockCoordinator =>
    isRecord(value) && typeof value.request === "function";

const supportsLockSignalOption = (coordinator: OAuthLockCoordinator): coordinator is OAuthSignalLockCoordinator => {
    const LockManagerCtor = ambientGlobal().LockManager;
    return (typeof LockManagerCtor === "function" && coordinator instanceof LockManagerCtor)
        || coordinator.request.length >= 3;
};

interface BrowserLocationLike {
    readonly origin?: string;
    readonly pathname?: string;
    readonly search?: string;
    readonly hash?: string;
    assign(url: string): void;
    replace(url: string): void;
}

interface BrowserWindowLike {
    addEventListener(type: string, listener: (event: Event) => void): void;
    removeEventListener(type: string, listener: (event: Event) => void): void;
}

const ambientGlobal = (): Readonly<Record<string, unknown>> =>
    isRecord(globalThis) ? globalThis : {};

const resolveBrowserWindow = (): BrowserWindowLike | null => {
    const win = ambientGlobal().window;
    if (!isRecord(win)) return null;
    const addFn = win.addEventListener;
    const removeFn = win.removeEventListener;
    if (typeof addFn !== "function" || typeof removeFn !== "function") return null;
    return {
        addEventListener: (type, listener) => { Reflect.apply(addFn, win, [type, listener]); },
        removeEventListener: (type, listener) => { Reflect.apply(removeFn, win, [type, listener]); },
    };
};

const resolveBrowserLocation = (): BrowserLocationLike | null => {
    const loc = ambientGlobal().location;
    if (!isRecord(loc)) return null;
    const assignFn = loc.assign;
    const replaceFn = loc.replace;
    return {
        ...(typeof loc.origin === "string" ? { origin: loc.origin } : {}),
        ...(typeof loc.pathname === "string" ? { pathname: loc.pathname } : {}),
        ...(typeof loc.search === "string" ? { search: loc.search } : {}),
        ...(typeof loc.hash === "string" ? { hash: loc.hash } : {}),
        assign: (url) => {
            if (typeof assignFn === "function") Reflect.apply(assignFn, loc, [url]);
        },
        replace: (url) => {
            if (typeof replaceFn === "function") Reflect.apply(replaceFn, loc, [url]);
        },
    };
};

const resolveAmbientStorage = (target: "localStorage" | "sessionStorage"): OAuthStorageLike | null => {
    try {
        if (resolveBrowserWindow() === null) {
            const desc = Object.getOwnPropertyDescriptor(globalThis, target);
            if (!desc || !("value" in desc)) return null;
            return isStorageLike(desc.value) ? desc.value : null;
        }
        const candidate = ambientGlobal()[target];
        return isStorageLike(candidate) ? candidate : null;
    } catch {
        return null;
    }
};

const resolveAmbientLocks = (): OAuthLockCoordinator | null => {
    try {
        const nav: unknown = typeof navigator !== "undefined" ? navigator : null;
        if (!isRecord(nav)) return null;
        return isLockCoordinator(nav.locks) ? nav.locks : null;
    } catch {
        return null;
    }
};

const randomStateToken = (): string => {
    const bytes = new Uint8Array(VERIFIER_OCTETS);
    globalThis.crypto.getRandomValues(bytes);
    return toBase64Url(bytes);
};

const resolveOriginOption = (opt: string | (() => string) | undefined, fallback: () => string): string => {
    const raw = typeof opt === "function" ? opt() : opt ?? fallback();
    return raw.replace(/\/+$/u, "");
};

const ambientWebOrigin = (): string => {
    const raw = resolveBrowserLocation()?.origin;
    return typeof raw === "string" && raw.length > 0 && raw !== "null" ? raw : "http://127.0.0.1";
};

const ambientReturnTo = (): string => {
    const loc = resolveBrowserLocation();
    if (loc === null) return "/";
    return normalizeOAuthReturnTo(`${loc.pathname ?? "/"}${loc.search ?? ""}${loc.hash ?? ""}`);
};

const abortReasonError = (signal: AbortSignal): Error => {
    const reason: unknown = signal.reason;
    if (reason instanceof Error) return reason;
    return new DOMException(typeof reason === "string" && reason.length > 0 ? reason : "Operation aborted.", "AbortError");
};

const raceSignal = <T>(work: Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (signal === undefined) return work;
    if (signal.aborted) {
        void work.catch(() => undefined);
        return Promise.reject(abortReasonError(signal));
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => {
            reject(abortReasonError(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        work.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (err) => {
                signal.removeEventListener("abort", onAbort);
                reject(err);
            },
        );
    });
};

interface BoundedDeadline {
    readonly signal: AbortSignal;
    cleanup(): void;
}

const createBoundedDeadline = (signals: readonly (AbortSignal | undefined)[], timeoutMs: number): BoundedDeadline => {
    const controller = new AbortController();
    const cleanups: Array<() => void> = [];
    for (const parent of signals) {
        if (parent === undefined) continue;
        if (parent.aborted) {
            controller.abort(parent.reason);
            break;
        }
        const onParentAbort = (): void => {
            controller.abort(parent.reason);
        };
        parent.addEventListener("abort", onParentAbort, { once: true });
        cleanups.push(() => {
            parent.removeEventListener("abort", onParentAbort);
        });
    }
    if (!controller.signal.aborted && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        const timer = setTimeout(() => {
            controller.abort(new DOMException("OAuth request timed out.", "TimeoutError"));
        }, timeoutMs);
        if (isRecord(timer) && typeof timer.unref === "function") {
            timer.unref();
        }
        cleanups.push(() => {
            clearTimeout(timer);
        });
    }
    return {
        signal: controller.signal,
        cleanup(): void {
            while (cleanups.length > 0) {
                cleanups.pop()?.();
            }
        },
    };
};

const fetchBoundedResponse = async (
    input: Parameters<typeof globalThis.fetch>[0],
    init: RequestInit | undefined,
    fetchImpl: typeof globalThis.fetch,
    deadlineSignal: AbortSignal,
): Promise<Response> => {
    const mergedSignal = init?.signal ? AbortSignal.any([init.signal, deadlineSignal]) : deadlineSignal;
    return await raceSignal(fetchImpl(input, { ...init, signal: mergedSignal }), mergedSignal);
};

const readBoundedJson = async (res: Response, deadlineSignal: AbortSignal): Promise<unknown> => {
    try {
        return await raceSignal(res.json(), deadlineSignal);
    } catch (err) {
        void res.body?.cancel().catch(() => undefined);
        throw err;
    }
};

/**
 * {§client-oauth-pkce} Shared browser OAuth 2.1 / OIDC PKCE grant manager across same-origin HTTP daemon modules
 * (`/`, extension pages, and `/auth/callback`), coordinating token refresh across tabs via Web Locks
 * (`navigator.locks`) so one-time rotating refresh tokens never race across concurrent surfaces.
 */
export class BrowserOAuthClient {
    readonly #acpOriginOption: string | (() => string) | undefined;
    readonly #webOriginOption: string | (() => string) | undefined;
    readonly #clientId: string;
    readonly #scopes: readonly string[];
    readonly #localStorageOption: OAuthStorageLike | null | undefined;
    readonly #sessionStorageOption: OAuthStorageLike | null | undefined;
    readonly #locksOption: OAuthLockCoordinator | null | undefined;
    readonly #fetchOption: typeof globalThis.fetch | undefined;
    readonly #now: () => number;
    readonly #timeoutMs: number;
    readonly #closeController = new AbortController();
    readonly #singleFlight = new SingleFlightRefresh<OAuthStoredGrant | null>();
    readonly #listeners = new Set<() => void>();
    #redirectInFlight: Promise<OAuthUnauthorizedRecoveryResult> | null = null;
    #channel: BroadcastChannel | null = null;
    readonly #onWindowStorage = (event: Event): void => {
        if ("key" in event && (event.key === null || event.key === OIDC_GRANT_STORAGE_KEY)) {
            this.#notifyListeners();
        }
    };

    constructor(options: BrowserOAuthClientOptions = {}) {
        this.#acpOriginOption = options.acpOrigin;
        this.#webOriginOption = options.webOrigin;
        this.#clientId = options.clientId ?? PUBLIC_CLIENT_ID;
        this.#scopes = options.scopes ?? PUBLIC_SCOPES;
        this.#localStorageOption = options.localStorage;
        this.#sessionStorageOption = options.sessionStorage;
        this.#locksOption = options.locks;
        this.#fetchOption = options.fetch;
        this.#now = options.now ?? (() => Date.now());
        this.#timeoutMs = options.timeoutMs ?? OAUTH_TIMEOUT_MS;

        const win = resolveBrowserWindow();
        if (win !== null) {
            win.addEventListener("storage", this.#onWindowStorage);
        }
        if (typeof BroadcastChannel === "function") {
            try {
                this.#channel = new BroadcastChannel(OIDC_BROADCAST_CHANNEL);
                this.#channel.onmessage = () => {
                    this.#notifyListeners();
                };
            } catch {
                this.#channel = null;
            }
        }
    }

    close(): void {
        this.#closeController.abort(new DOMException("BrowserOAuthClient closed.", "AbortError"));
        const win = resolveBrowserWindow();
        if (win !== null) {
            win.removeEventListener("storage", this.#onWindowStorage);
        }
        if (this.#channel !== null) {
            this.#channel.close();
            this.#channel = null;
        }
        this.#listeners.clear();
    }

    onGrantChange(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }

    acpOrigin(): string {
        return resolveOriginOption(this.#acpOriginOption, ambientWebOrigin);
    }

    webOrigin(): string {
        return resolveOriginOption(this.#webOriginOption, ambientWebOrigin);
    }

    #localStorage(): OAuthStorageLike | null {
        return this.#localStorageOption !== undefined ? this.#localStorageOption : resolveAmbientStorage("localStorage");
    }

    #sessionStorage(): OAuthStorageLike | null {
        return this.#sessionStorageOption !== undefined ? this.#sessionStorageOption : resolveAmbientStorage("sessionStorage");
    }

    #locks(): OAuthLockCoordinator | null {
        return this.#locksOption !== undefined ? this.#locksOption : resolveAmbientLocks();
    }

    #fetch(): typeof globalThis.fetch {
        return this.#fetchOption ?? globalThis.fetch;
    }

    #storageGet(storage: OAuthStorageLike | null, key: string): string | null {
        try {
            return storage ? storage.getItem(key) : null;
        } catch {
            return null;
        }
    }

    #storageSet(storage: OAuthStorageLike | null, key: string, value: string): void {
        try {
            storage?.setItem(key, value);
        } catch {
            /* Web Storage unavailable or quota exceeded */
        }
    }

    #storageRemove(storage: OAuthStorageLike | null, key: string): void {
        try {
            storage?.removeItem(key);
        } catch {
            /* Web Storage unavailable */
        }
    }

    #notifyListeners(broadcast = false): void {
        if (broadcast && this.#channel !== null) {
            try {
                // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage is same-origin by specification and takes one argument
                this.#channel.postMessage("grant-changed");
            } catch {
                /* BroadcastChannel closed */
            }
        }
        for (const listener of this.#listeners) listener();
    }

    readGrant(origin = this.acpOrigin()): OAuthStoredGrant | null {
        const raw = this.#storageGet(this.#localStorage(), OIDC_GRANT_STORAGE_KEY);
        if (raw === null || raw.length === 0) return null;
        try {
            const parsed: unknown = JSON.parse(raw);
            if (
                !isRecord(parsed)
                || parsed.acpOrigin !== origin
                || typeof parsed.issuer !== "string" || parsed.issuer.length === 0
                || typeof parsed.clientId !== "string" || parsed.clientId.length === 0
                || typeof parsed.tokenEndpoint !== "string" || parsed.tokenEndpoint.length === 0
                || typeof parsed.accessToken !== "string" || parsed.accessToken.length === 0
            ) {
                return null;
            }
            return {
                acpOrigin: parsed.acpOrigin,
                issuer: parsed.issuer,
                clientId: parsed.clientId,
                tokenEndpoint: parsed.tokenEndpoint,
                accessToken: parsed.accessToken,
                ...(typeof parsed.refreshToken === "string" && parsed.refreshToken.length > 0
                    ? { refreshToken: parsed.refreshToken }
                    : {}),
                ...(typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt)
                    ? { expiresAt: parsed.expiresAt }
                    : {}),
            };
        } catch {
            return null;
        }
    }

    hasActiveGrant(origin = this.acpOrigin()): boolean {
        return this.readGrant(origin) !== null;
    }

    writeGrant(grant: OAuthStoredGrant): void {
        this.#storageSet(this.#localStorage(), OIDC_GRANT_STORAGE_KEY, JSON.stringify(grant));
        this.#notifyListeners(true);
    }

    clearState(): void {
        const hadGrant = this.#storageGet(this.#localStorage(), OIDC_GRANT_STORAGE_KEY) !== null;
        this.#storageRemove(this.#localStorage(), OIDC_GRANT_STORAGE_KEY);
        this.#storageRemove(this.#sessionStorage(), OIDC_PKCE_STORAGE_KEY);
        if (hadGrant) this.#notifyListeners(true);
    }

    async accessHeaders(
        signal?: AbortSignal,
        fetchImpl = this.#fetch(),
    ): Promise<Readonly<Record<string, string>>> {
        const token = await this.ensureValidAccessToken(signal, fetchImpl);
        return token !== null ? { Authorization: `Bearer ${token}` } : {};
    }

    async ensureValidAccessToken(
        signal?: AbortSignal,
        fetchImpl = this.#fetch(),
    ): Promise<string | null> {
        const grant = this.readGrant();
        if (grant === null) return null;
        if (typeof grant.expiresAt === "number" && this.#now() + EXPIRY_LEAD >= grant.expiresAt) {
            if (typeof grant.refreshToken === "string" && grant.refreshToken.length > 0) {
                const refreshed = await this.refreshGrant(grant, signal, fetchImpl);
                return refreshed?.accessToken ?? null;
            }
            this.clearState();
            return null;
        }
        return grant.accessToken;
    }

    refreshGrant(
        grant: OAuthStoredGrant | null = this.readGrant(),
        signal?: AbortSignal,
        fetchImpl = this.#fetch(),
        timeoutMs = this.#timeoutMs,
    ): Promise<OAuthStoredGrant | null> {
        if (
            signal?.aborted
            || this.#closeController.signal.aborted
            || grant === null
            || typeof grant.refreshToken !== "string"
            || grant.refreshToken.length === 0
        ) {
            return Promise.resolve(null);
        }
        const staleRefreshToken = grant.refreshToken;
        const staleAccessToken = grant.accessToken;
        const origin = grant.acpOrigin;
        const lockName = `${OIDC_REFRESH_LOCK_PREFIX}${origin}`;

        const flight = this.#singleFlight.run(`${origin}:${staleRefreshToken}`, () => {
            const flightDeadline = createBoundedDeadline([this.#closeController.signal], timeoutMs);
            const executeRefresh = async (): Promise<OAuthStoredGrant | null> => {
                if (flightDeadline.signal.aborted) return null;
                // Re-read storage inside the lock: if a sibling tab (`/`, extension surface, etc.) already rotated
                // or cleared the grant while we waited on `navigator.locks`, adopt its result without
                // re-submitting the already-consumed refresh_token.
                const latest = this.readGrant(origin);
                if (latest !== null) {
                    const tokenRotated = latest.accessToken !== staleAccessToken || latest.refreshToken !== staleRefreshToken;
                    const latestValid = latest.expiresAt === undefined || this.#now() + EXPIRY_LEAD < latest.expiresAt;
                    if (tokenRotated && latestValid) {
                        return latest;
                    }
                }
                const activeGrant = latest ?? grant;
                const activeRefresh = activeGrant.refreshToken;
                if (typeof activeRefresh !== "string" || activeRefresh.length === 0) {
                    return null;
                }
                // If another tab already cleared `localStorage` on 400/401, do not hammer tokenEndpoint again.
                if (latest === null && this.#storageGet(this.#localStorage(), OIDC_GRANT_STORAGE_KEY) === null) {
                    return null;
                }

                try {
                    const body = new URLSearchParams({
                        grant_type: "refresh_token",
                        client_id: activeGrant.clientId,
                        refresh_token: activeRefresh,
                    });
                    const res = await fetchBoundedResponse(
                        activeGrant.tokenEndpoint,
                        {
                            method: "POST",
                            headers: { "content-type": "application/x-www-form-urlencoded" },
                            body: body.toString(),
                            cache: "no-store",
                        },
                        fetchImpl,
                        flightDeadline.signal,
                    );
                    if (!res.ok) {
                        if (res.status === 400 || res.status === 401) this.clearState();
                        void res.body?.cancel().catch(() => undefined);
                        return null;
                    }
                    const payload = await readBoundedJson(res, flightDeadline.signal);
                    if (!isRecord(payload)) return null;
                    const accessToken = selectOAuthBearerToken(payload);
                    if (accessToken === null) return null;
                    const expiresAt = resolveTokenExpiresAt(payload.expires_in, accessToken, this.#now());
                    const nextRefreshToken = typeof payload.refresh_token === "string" && payload.refresh_token.trim().length > 0
                        ? payload.refresh_token.trim()
                        : activeRefresh;
                    const updated: OAuthStoredGrant = {
                        acpOrigin: activeGrant.acpOrigin,
                        issuer: activeGrant.issuer,
                        clientId: activeGrant.clientId,
                        tokenEndpoint: activeGrant.tokenEndpoint,
                        accessToken,
                        ...(nextRefreshToken.length > 0 ? { refreshToken: nextRefreshToken } : {}),
                        ...(expiresAt !== undefined ? { expiresAt } : {}),
                    };
                    this.writeGrant(updated);
                    return updated;
                } catch {
                    return null;
                }
            };

            const coordinator = this.#locks();
            const runLocked = (): Promise<OAuthStoredGrant | null> => {
                if (coordinator === null) return executeRefresh();
                if (!supportsLockSignalOption(coordinator)) {
                    return raceSignal(coordinator.request(lockName, executeRefresh), flightDeadline.signal);
                }
                return coordinator.request(lockName, { signal: flightDeadline.signal }, executeRefresh);
            };

            return runLocked()
                .catch(() => null)
                .finally(() => {
                    flightDeadline.cleanup();
                });
        });

        return raceSignal(flight, signal).catch(() => null);
    }

    async recoverFromUnauthorized(options: {
        readonly signal?: AbortSignal;
        readonly returnTo?: string;
        readonly redirectOnDiscovery?: boolean;
        readonly fetchImpl?: typeof globalThis.fetch;
        readonly navigate?: (url: string) => void;
        readonly timeoutMs?: number;
    } = {}): Promise<OAuthUnauthorizedRecoveryResult> {
        const {
            signal,
            returnTo = ambientReturnTo(),
            redirectOnDiscovery = true,
            fetchImpl = this.#fetch(),
            navigate = (url: string) => { resolveBrowserLocation()?.assign(url); },
            timeoutMs = this.#timeoutMs,
        } = options;

        if (signal?.aborted || this.#closeController.signal.aborted) {
            return { status: "unavailable" };
        }

        const current = this.readGrant();
        if (current !== null && typeof current.refreshToken === "string" && current.refreshToken.length > 0) {
            const refreshed = await this.refreshGrant(current, signal, fetchImpl, timeoutMs);
            if (refreshed !== null) {
                return { status: "refreshed", accessToken: refreshed.accessToken };
            }
            if (signal?.aborted) {
                return { status: "unavailable" };
            }
        }

        this.clearState();
        if (!redirectOnDiscovery) {
            return { status: "signed-out" };
        }
        if (this.#redirectInFlight === null) {
            const origin = this.acpOrigin();
            const discoveryDeadline = createBoundedDeadline([this.#closeController.signal], timeoutMs);
            const boundedDiscoveryFetch: typeof globalThis.fetch = async (input, init) => {
                const res = await fetchBoundedResponse(
                    input,
                    { ...init, cache: "no-store" },
                    fetchImpl,
                    discoveryDeadline.signal,
                );
                if (!res.ok) {
                    void res.body?.cancel().catch(() => undefined);
                    return res;
                }
                const parsed = await readBoundedJson(res, discoveryDeadline.signal);
                return new Response(JSON.stringify(parsed), {
                    status: res.status,
                    headers: { "content-type": "application/json" },
                });
            };

            this.#redirectInFlight = (async (): Promise<OAuthUnauthorizedRecoveryResult> => {
                try {
                    const prm = await discoverProtectedResourceMetadata(origin, boundedDiscoveryFetch);
                    const issuer = prm.authorizationServers[0];
                    if (issuer === undefined) return { status: "unavailable" };
                    const asMeta = await discoverAuthorizationServerMetadata(issuer, boundedDiscoveryFetch);

                    const clientId = prm.clientId ?? this.#clientId;
                    const redirectUri = prm.redirectUri ?? new URL("/auth/callback", this.webOrigin()).href;
                    const scopes = prm.scopesSupported !== undefined && prm.scopesSupported.length > 0
                        ? prm.scopesSupported
                        : this.#scopes;
                    const state = randomStateToken();
                    const pkce = await generatePkcePair();
                    const tx: OAuthPkceTransaction = {
                        state,
                        verifier: pkce.codeVerifier,
                        returnTo: normalizeOAuthReturnTo(returnTo),
                        acpOrigin: origin,
                        issuer,
                        clientId,
                        tokenEndpoint: asMeta.tokenEndpoint,
                        redirectUri,
                        createdAt: this.#now(),
                    };
                    this.#storageSet(this.#sessionStorage(), OIDC_PKCE_STORAGE_KEY, JSON.stringify(tx));

                    const authUrl = new URL(asMeta.authorizationEndpoint);
                    authUrl.searchParams.set("response_type", "code");
                    authUrl.searchParams.set("client_id", clientId);
                    authUrl.searchParams.set("redirect_uri", redirectUri);
                    authUrl.searchParams.set("code_challenge", pkce.codeChallenge);
                    authUrl.searchParams.set("code_challenge_method", pkce.codeChallengeMethod);
                    authUrl.searchParams.set("state", state);
                    authUrl.searchParams.set("scope", scopes.join(" "));

                    navigate(authUrl.href);
                    return { status: "redirecting", authorizationUrl: authUrl.href };
                } catch {
                    return { status: "unavailable" };
                } finally {
                    discoveryDeadline.cleanup();
                    this.#redirectInFlight = null;
                }
            })();
        }

        return await raceSignal(this.#redirectInFlight, signal).catch(() => ({ status: "unavailable" }));
    }

    async completeCallback(options: {
        readonly search?: string;
        readonly fetchImpl?: typeof globalThis.fetch;
        readonly replace?: (url: string) => void;
        readonly timeoutMs?: number;
    } = {}): Promise<OAuthCallbackCompletionResult> {
        const {
            search = resolveBrowserLocation()?.search ?? "",
            fetchImpl = this.#fetch(),
            replace = (url: string) => { resolveBrowserLocation()?.replace(url); },
            timeoutMs = this.#timeoutMs,
        } = options;

        const rawTx = this.#storageGet(this.#sessionStorage(), OIDC_PKCE_STORAGE_KEY);
        this.#storageRemove(this.#sessionStorage(), OIDC_PKCE_STORAGE_KEY);

        let tx: OAuthPkceTransaction | null = null;
        if (rawTx !== null && rawTx.length > 0) {
            try {
                const parsed: unknown = JSON.parse(rawTx);
                if (
                    isRecord(parsed)
                    && typeof parsed.state === "string" && parsed.state.length > 0
                    && typeof parsed.verifier === "string" && parsed.verifier.length > 0
                    && typeof parsed.acpOrigin === "string" && parsed.acpOrigin.length > 0
                    && typeof parsed.issuer === "string" && parsed.issuer.length > 0
                    && typeof parsed.clientId === "string" && parsed.clientId.length > 0
                    && typeof parsed.tokenEndpoint === "string" && parsed.tokenEndpoint.length > 0
                    && typeof parsed.redirectUri === "string" && parsed.redirectUri.length > 0
                ) {
                    tx = {
                        state: parsed.state,
                        verifier: parsed.verifier,
                        returnTo: normalizeOAuthReturnTo(parsed.returnTo),
                        acpOrigin: parsed.acpOrigin,
                        issuer: parsed.issuer,
                        clientId: parsed.clientId,
                        tokenEndpoint: parsed.tokenEndpoint,
                        redirectUri: parsed.redirectUri,
                        createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
                    };
                }
            } catch {
                tx = null;
            }
        }

        const safeReturnTo = tx?.returnTo ?? "/";
        const params = new URLSearchParams(search);
        const oauthError = params.get("error");
        if (oauthError !== null && oauthError.length > 0) {
            const desc = params.get("error_description")?.trim();
            return {
                ok: false,
                returnTo: safeReturnTo,
                message: desc && desc.length > 0 ? desc : `Sign-in was refused (${oauthError}).`,
            };
        }

        const stateParam = params.get("state") ?? "";
        const codeParam = params.get("code") ?? "";
        if (tx === null || stateParam.length === 0 || stateParam !== tx.state || codeParam.length === 0) {
            return {
                ok: false,
                returnTo: safeReturnTo,
                message: "Sign-in state did not match this browser tab. Start sign-in again from Home.",
            };
        }

        const callbackDeadline = createBoundedDeadline([this.#closeController.signal], timeoutMs);
        try {
            const body = new URLSearchParams({
                grant_type: "authorization_code",
                client_id: tx.clientId,
                code: codeParam,
                redirect_uri: tx.redirectUri,
                code_verifier: tx.verifier,
            });
            const res = await fetchBoundedResponse(
                tx.tokenEndpoint,
                {
                    method: "POST",
                    headers: { "content-type": "application/x-www-form-urlencoded" },
                    body: body.toString(),
                    cache: "no-store",
                },
                fetchImpl,
                callbackDeadline.signal,
            );
            if (!res.ok) {
                void res.body?.cancel().catch(() => undefined);
                return { ok: false, returnTo: safeReturnTo, message: `Token exchange failed (${res.status}).` };
            }
            const payload = await readBoundedJson(res, callbackDeadline.signal);
            if (!isRecord(payload)) {
                return { ok: false, returnTo: safeReturnTo, message: "The identity provider returned an invalid token response." };
            }
            const accessToken = selectOAuthBearerToken(payload);
            if (accessToken === null) {
                return { ok: false, returnTo: safeReturnTo, message: "The identity provider returned no bearer token." };
            }
            const expiresAt = resolveTokenExpiresAt(payload.expires_in, accessToken, this.#now());
            const refreshToken = typeof payload.refresh_token === "string" && payload.refresh_token.trim().length > 0
                ? payload.refresh_token.trim()
                : undefined;
            const grant: OAuthStoredGrant = {
                acpOrigin: tx.acpOrigin,
                issuer: tx.issuer,
                clientId: tx.clientId,
                tokenEndpoint: tx.tokenEndpoint,
                accessToken,
                ...(refreshToken !== undefined ? { refreshToken } : {}),
                ...(expiresAt !== undefined ? { expiresAt } : {}),
            };
            this.writeGrant(grant);
            replace(safeReturnTo);
            return { ok: true, returnTo: safeReturnTo, grant };
        } catch {
            return { ok: false, returnTo: safeReturnTo, message: "Could not reach the identity provider token endpoint." };
        } finally {
            callbackDeadline.cleanup();
        }
    }
}
