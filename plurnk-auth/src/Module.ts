import { discoverAuthorizationServerMetadata } from "@plurnk/plurnk-client-kit";
import {
    Problems,
    buildCorsHeaders,
    requestOrigin,
    resolvePublicOrigin,
    type ProblemDetails,
    type RequestHeaders,
    type WorkloadIdentityFace,
} from "@plurnk/plurnk-contracts";
import { InFlightTracker, writeHttpProblem, type ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { DaemonModule, ModuleSetupSeam } from "@plurnk/plurnk-modules";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
    AUTH_CALLBACK_PATH,
    AUTH_CALLBACK_SCRIPT_PATH,
    CALLBACK_HTML,
    CALLBACK_MODULE_JS,
    callbackSecurityHeaders,
} from "./CallbackPage.ts";
import type OidcVerifier from "./OidcVerifier.ts";
import type WagIdentity from "./WagIdentity.ts";
import type WagTokenExchange from "./WagTokenExchange.ts";
import { resolveModuleOptions, type ModuleOptions, type ResolvedModuleOptions } from "./config.ts";

export type { ModuleOptions, TrustedWagIssuer } from "./config.ts";

export type AuthSetupSeam = Pick<ModuleSetupSeam, "credentials" | "httpAddress"> &
    Partial<Pick<ModuleSetupSeam, "workloadIdentity" | "serviceStateDirectory">>;
export type AuthPort = Pick<ApplicationPort, "credentials" | "httpAddress" | "registerHttpRoute"> &
    Partial<Pick<ApplicationPort, "workloadIdentity">>;

const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
const CLIENT_METADATA_PATH = "/auth/client-metadata.json";
const JWKS_PATH = "/.well-known/jwks.json";
const AS_METADATA_PATH = "/.well-known/oauth-authorization-server";
const TOKEN_PATH = "/auth/token";
const MAX_TOKEN_FORM_BYTES = 65_536;

const authProblem = (code: string, status: number, detail: string, extensions: Readonly<Record<string, unknown>> = {}): ProblemDetails =>
    Problems.create("auth:http", code, status, detail, extensions);

class SharedWagRuntime {
    readonly opts: ResolvedModuleOptions;
    #stateDirResolver: (() => Promise<string | null>) | undefined;
    #listener: (() => { readonly host: string; readonly port: number; readonly socketPath?: string }) | null = null;
    #identityPromise: Promise<WagIdentity> | null = null;
    #exchangePromise: Promise<WagTokenExchange> | null = null;

    constructor(opts: ResolvedModuleOptions) {
        this.opts = opts;
    }

    bindSeam(seam: AuthSetupSeam): void {
        this.#listener = () => seam.httpAddress();
        if (seam.serviceStateDirectory !== undefined) {
            const getStateDir = seam.serviceStateDirectory.bind(seam);
            this.#stateDirResolver = () => getStateDir("@plurnk/plurnk-auth");
        }
    }

    resolveWorkloadIssuer(req: RequestHeaders = { headers: {} }): string | null {
        if (this.opts.wagIssuer.length > 0) return this.opts.wagIssuer;
        if (this.#listener === null) return null;
        try {
            const addr = this.#listener();
            if (addr.port === 0 && (addr.socketPath !== undefined || addr.host.length === 0)) {
                const hostHeader = req.headers.host;
                if (typeof hostHeader !== "string" || hostHeader.trim().length === 0) return null;
            }
            return resolvePublicOrigin(req, addr);
        } catch {
            return null;
        }
    }

    loadIdentity(): Promise<WagIdentity> {
        if (this.#identityPromise === null) {
            const pending = import("./WagIdentity.ts").then(({ default: Identity }) => new Identity({
                resolveStateDir: () => this.#stateDirResolver?.() ?? Promise.resolve(null),
                defaultTtlSeconds: this.opts.wagTtlSeconds,
                delegates: this.opts.delegates,
            })).catch((error: unknown) => {
                if (this.#identityPromise === pending) this.#identityPromise = null;
                throw error;
            });
            this.#identityPromise = pending;
        }
        return this.#identityPromise;
    }

    loadExchange(): Promise<WagTokenExchange> {
        if (this.#exchangePromise === null) {
            const pending = Promise.all([
                this.loadIdentity(),
                import("./WagTokenExchange.ts"),
            ]).then(([identity, { default: Exchange }]) => new Exchange({
                trustedIssuers: this.opts.wagIssuers,
                identity,
                ttlSeconds: this.opts.wagTtlSeconds,
                allowLocalOperator: this.opts.hostsWagTokenEndpoint && this.opts.issuer.length === 0,
                ...(this.opts.fetch === undefined ? {} : { fetch: this.opts.fetch }),
            })).catch((error: unknown) => {
                if (this.#exchangePromise === pending) this.#exchangePromise = null;
                throw error;
            });
            this.#exchangePromise = pending;
        }
        return this.#exchangePromise;
    }

    createWorkloadIdentityFace(): WorkloadIdentityFace {
        return {
            issuer: (req) => this.resolveWorkloadIssuer(req),
            jwks: async () => (await this.loadIdentity()).jwks(),
            signGrant: async (request) => {
                const issuer = this.resolveWorkloadIssuer();
                if (issuer === null || issuer.length === 0) {
                    throw new Error(
                        "Outbound WAG signing requires `PLURNK_AUTH_WAG_ISSUER` when the daemon has no TCP HTTP listener.",
                    );
                }
                return (await this.loadIdentity()).signGrant(issuer, request);
            },
        };
    }
}

// {§workload-identity} — zero-mount setup module so headless/listener-less daemons still publish `seam.workloadIdentity`.
export class WorkloadIdentityModule implements DaemonModule<AuthSetupSeam, AuthPort> {
    readonly mounts: readonly string[] = Object.freeze([]);
    readonly #runtime: SharedWagRuntime;

    constructor(runtime: SharedWagRuntime) {
        this.#runtime = runtime;
    }

    setup(seam: AuthSetupSeam): void {
        this.#runtime.bindSeam(seam);
        if (seam.workloadIdentity !== undefined && seam.workloadIdentity.face() === null) {
            seam.workloadIdentity.publish(this.#runtime.createWorkloadIdentityFace());
        }
    }
}

const readBoundedFormBody = async (
    req: IncomingMessage,
    maxBytes: number,
): Promise<{ readonly ok: true; readonly body: string } | { readonly ok: false }> => {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        total += buf.byteLength;
        if (total > maxBytes) return { ok: false };
        chunks.push(buf);
    }
    return { ok: true, body: Buffer.concat(chunks).toString("utf8") };
};

// {§auth-oauth} {§auth-wag} — optional OIDC / OAuth 2.1 resource-server and WAG federation HTTP module.
export default class Module implements DaemonModule<AuthSetupSeam, AuthPort> {
    readonly #opts: ResolvedModuleOptions;
    readonly #runtime: SharedWagRuntime;
    readonly #hostsClientMetadata: boolean;
    readonly #hostsLocalCallback: boolean;
    #verifierPromise: Promise<OidcVerifier> | null = null;
    #tokenOriginPromise: Promise<string | null> | null = null;
    readonly #inFlight = new InFlightTracker();
    #listener!: AuthSetupSeam["httpAddress"];
    #started = false;
    #stopping = false;
    readonly mounts: readonly string[];

    private constructor(opts: ResolvedModuleOptions, runtime: SharedWagRuntime) {
        this.#opts = opts;
        this.#runtime = runtime;
        this.#hostsClientMetadata = this.#opts.issuer.length > 0;
        this.#hostsLocalCallback = this.#opts.issuer.length > 0 && this.#opts.callbackUrl.length === 0;
        const claimed: string[] = [];
        if (this.#opts.authenticates) {
            claimed.push(PROTECTED_RESOURCE_PATH);
        }
        if (this.#hostsClientMetadata) {
            claimed.push(CLIENT_METADATA_PATH);
        }
        if (this.#hostsLocalCallback) {
            claimed.push(AUTH_CALLBACK_SCRIPT_PATH, AUTH_CALLBACK_PATH);
        }
        if (this.#opts.hostsJwks) {
            claimed.push(JWKS_PATH);
        }
        if (this.#opts.hostsWagTokenEndpoint) {
            claimed.push(AS_METADATA_PATH, TOKEN_PATH);
        }
        this.mounts = Object.freeze(claimed);
    }

    static create(options: ModuleOptions = {}): Module {
        const opts = resolveModuleOptions(options);
        const runtime = new SharedWagRuntime(opts);
        return new Module(opts, runtime);
    }

    static createModules(options: ModuleOptions = {}): readonly [WorkloadIdentityModule, Module] {
        const opts = resolveModuleOptions(options);
        const runtime = new SharedWagRuntime(opts);
        return [new WorkloadIdentityModule(runtime), new Module(opts, runtime)];
    }

    // Defer loading `OidcVerifier` (`jose`) until bearer verification actually runs (#1578).
    #loadVerifier(): Promise<OidcVerifier> {
        if (this.#verifierPromise === null) {
            const pending = import("./OidcVerifier.ts").then(({ default: Verifier }) => new Verifier({
                issuer: this.#opts.issuer,
                audience: this.#opts.audience,
                allowedUsers: this.#opts.allowedUsers,
                allowedWorkloads: this.#opts.allowedWorkloads,
                delegates: this.#opts.delegates,
                ...(this.#opts.fetch === undefined ? {} : { fetch: this.#opts.fetch }),
            })).catch((error: unknown) => {
                if (this.#verifierPromise === pending) this.#verifierPromise = null;
                throw error;
            });
            this.#verifierPromise = pending;
        }
        return this.#verifierPromise;
    }

    setup(seam: AuthSetupSeam): void {
        if (this.#started) throw new Error("Cannot call setup() on an already-started Auth Module.");
        this.#listener = () => seam.httpAddress();
        this.#runtime.bindSeam(seam);
        if (seam.workloadIdentity !== undefined && seam.workloadIdentity.face() === null) {
            seam.workloadIdentity.publish(this.#runtime.createWorkloadIdentityFace());
        }
        if (this.#opts.authenticates) {
            seam.credentials.publish({
                issuer: (req) => this.#resourceOrigin(req),
                ...(this.#opts.issuer.length > 0 ? { authorizationServer: this.#opts.issuer } : {}),
                scopesSupported: this.#opts.scopes,
                verify: async (token) => {
                    if (this.#opts.hostsWagTokenEndpoint) {
                        const localClaims = await (await this.#runtime.loadIdentity()).verifyAccessToken(
                            token,
                            this.#resourceOrigin(),
                        );
                        if (localClaims !== null) return localClaims;
                    }
                    if (this.#opts.issuer.length > 0) {
                        return (await this.#loadVerifier()).verify(token);
                    }
                    return null;
                },
            });
        }
    }

    start(seam: AuthPort): void {
        if (this.#started) throw new Error("Auth Module is already started.");
        if (this.mounts.length === 0) {
            this.#started = true;
            return;
        }
        this.#listener = () => seam.httpAddress();
        const route = (req: IncomingMessage, res: ServerResponse): Promise<void> =>
            this.#inFlight.track(this.#route(req, res));
        for (const prefix of this.mounts) seam.registerHttpRoute(prefix, route);
        this.#started = true;
        this.#stopping = false;
        if (this.#opts.hostsWagTokenEndpoint && this.#opts.issuer.length === 0) {
            void this.#inFlight.track(
                this.#runtime
                    .loadIdentity()
                    .then((identity) => identity.jwks())
                    .then(() => undefined, () => undefined),
            );
        }
    }

    stop(): void {
        this.#stopping = true;
    }

    async close(): Promise<void> {
        this.#stopping = true;
        if (!this.#started) return;
        await this.#inFlight.drain();
        this.#started = false;
        this.#stopping = false;
    }

    #resourceOrigin(req?: RequestHeaders): string {
        const listener = this.#listener();
        const resolved = resolvePublicOrigin(req ?? { headers: {} }, listener);
        if (resolved.length > 0 || req === undefined) {
            return resolved;
        }
        return requestOrigin(req, listener);
    }

    #corsHeaders(methods = "GET, HEAD, OPTIONS"): Record<string, string> {
        return buildCorsHeaders(this.#opts.allowOrigin, {
            methods,
            allowHeaders: "authorization, accept, content-type",
        });
    }

    async #callbackConnectOrigins(): Promise<readonly string[]> {
        const issuerOrigin = new URL(this.#opts.issuer).origin;
        if (this.#tokenOriginPromise === null) {
            const pending = discoverAuthorizationServerMetadata(
                this.#opts.issuer,
                this.#opts.fetch ?? globalThis.fetch,
            ).then((meta) => new URL(meta.tokenEndpoint).origin).catch(() => {
                if (this.#tokenOriginPromise === pending) this.#tokenOriginPromise = null;
                return null;
            });
            this.#tokenOriginPromise = pending;
        }
        const tokenOrigin = await this.#tokenOriginPromise;
        return tokenOrigin !== null && tokenOrigin !== issuerOrigin
            ? [issuerOrigin, tokenOrigin]
            : [issuerOrigin];
    }

    async #serveCallback(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
        if (pathname !== AUTH_CALLBACK_PATH && pathname !== AUTH_CALLBACK_SCRIPT_PATH) {
            writeHttpProblem(
                res,
                authProblem("route-not-found", 404, "The requested HTTP route does not exist.", { stage: "routing", retryable: false }),
                { "cache-control": "no-store" },
            );
            return;
        }
        if (req.method !== "GET" && req.method !== "HEAD") {
            writeHttpProblem(
                res,
                authProblem("method-not-allowed", 405, "Only GET and HEAD are supported on the OAuth callback surface.", { stage: "routing", retryable: false }),
                { "cache-control": "no-store", allow: "GET, HEAD" },
            );
            return;
        }
        if (pathname === AUTH_CALLBACK_SCRIPT_PATH) {
            res.writeHead(200, {
                "content-type": "text/javascript; charset=utf-8",
                "content-length": Buffer.byteLength(CALLBACK_MODULE_JS),
                "cache-control": "no-store",
                "referrer-policy": "no-referrer",
                "x-content-type-options": "nosniff",
            });
            res.end(req.method === "HEAD" ? undefined : CALLBACK_MODULE_JS);
            return;
        }
        const connectOrigins = await this.#callbackConnectOrigins();
        res.writeHead(200, {
            ...callbackSecurityHeaders(connectOrigins),
            "content-type": "text/html; charset=utf-8",
            "content-length": Buffer.byteLength(CALLBACK_HTML),
        });
        res.end(req.method === "HEAD" ? undefined : CALLBACK_HTML);
    }

    async #serveJwks(req: IncomingMessage, res: ServerResponse): Promise<void> {
        if (req.method !== "GET" && req.method !== "HEAD") {
            writeHttpProblem(
                res,
                authProblem("method-not-allowed", 405, "Only GET, HEAD, and OPTIONS are supported on JWKS metadata.", { stage: "routing", retryable: false }),
                { ...this.#corsHeaders(), allow: "GET, HEAD, OPTIONS" },
            );
            return;
        }
        const jwks = await (await this.#runtime.loadIdentity()).jwks();
        const body = JSON.stringify(jwks);
        res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "content-length": Buffer.byteLength(body),
            "cache-control": "public, max-age=300",
            ...this.#corsHeaders(),
        });
        res.end(req.method === "HEAD" ? undefined : body);
    }

    #serveAsMetadata(req: IncomingMessage, res: ServerResponse): void {
        if (req.method !== "GET" && req.method !== "HEAD") {
            writeHttpProblem(
                res,
                authProblem("method-not-allowed", 405, "Only GET, HEAD, and OPTIONS are supported on authorization server metadata.", { stage: "routing", retryable: false }),
                { ...this.#corsHeaders(), allow: "GET, HEAD, OPTIONS" },
            );
            return;
        }
        const resourceOrigin = this.#resourceOrigin(req);
        const metadata = {
            issuer: resourceOrigin,
            token_endpoint: `${resourceOrigin}${TOKEN_PATH}`,
            jwks_uri: `${resourceOrigin}${JWKS_PATH}`,
            response_types_supported: [],
            grant_types_supported: ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
            token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
            scopes_supported: this.#opts.scopes,
        };
        const body = JSON.stringify(metadata);
        res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "content-length": Buffer.byteLength(body),
            "cache-control": "no-store",
            ...this.#corsHeaders(),
        });
        res.end(req.method === "HEAD" ? undefined : body);
    }

    #serveClientMetadata(req: IncomingMessage, res: ServerResponse): void {
        if (req.method !== "GET" && req.method !== "HEAD") {
            writeHttpProblem(
                res,
                authProblem("method-not-allowed", 405, "Only GET, HEAD, and OPTIONS are supported on client ID metadata.", { stage: "routing", retryable: false }),
                { ...this.#corsHeaders(), allow: "GET, HEAD, OPTIONS" },
            );
            return;
        }
        const resourceOrigin = this.#resourceOrigin(req);
        const redirectUri =
            this.#opts.callbackUrl.length > 0 ? this.#opts.callbackUrl : `${resourceOrigin}/auth/callback`;
        const metadata = {
            client_id: `${resourceOrigin}${CLIENT_METADATA_PATH}`,
            client_name: "Plurnk",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
        };
        const body = JSON.stringify(metadata);
        res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "content-length": Buffer.byteLength(body),
            "cache-control": "no-store",
            ...this.#corsHeaders(),
        });
        res.end(req.method === "HEAD" ? undefined : body);
    }

    async #serveTokenExchange(req: IncomingMessage, res: ServerResponse): Promise<void> {
        if (req.method !== "POST") {
            writeHttpProblem(
                res,
                authProblem("method-not-allowed", 405, "Only POST and OPTIONS are supported on the token endpoint.", { stage: "routing", retryable: false }),
                { ...this.#corsHeaders("POST, OPTIONS"), allow: "POST, OPTIONS" },
            );
            return;
        }
        const contentType = (req.headers["content-type"] ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
        if (contentType !== "application/x-www-form-urlencoded") {
            const errBody = JSON.stringify({
                error: "invalid_request",
                error_description: "Token endpoint requires Content-Type: application/x-www-form-urlencoded.",
            });
            res.writeHead(400, {
                "content-type": "application/json; charset=utf-8",
                "content-length": Buffer.byteLength(errBody),
                "cache-control": "no-store",
                pragma: "no-cache",
                ...this.#corsHeaders("POST, OPTIONS"),
            });
            res.end(errBody);
            return;
        }
        const rawForm = await readBoundedFormBody(req, MAX_TOKEN_FORM_BYTES);
        if (!rawForm.ok) {
            writeHttpProblem(
                res,
                authProblem("payload-too-large", 413, "Token request body exceeds 64 KiB.", { stage: "authorization", retryable: false }),
                { "cache-control": "no-store", ...this.#corsHeaders("POST, OPTIONS") },
            );
            return;
        }
        const resourceOrigin = this.#resourceOrigin(req);
        const workloadIssuer = this.#runtime.resolveWorkloadIssuer(req);
        const outcome = await (await this.#runtime.loadExchange()).exchange(
            rawForm.body,
            resourceOrigin,
            req.headers.authorization,
            workloadIssuer ?? undefined,
        );
        const body = JSON.stringify(outcome.body);
        res.writeHead(outcome.status, {
            "content-type": "application/json; charset=utf-8",
            "content-length": Buffer.byteLength(body),
            "cache-control": "no-store",
            pragma: "no-cache",
            ...(outcome.status === 401 ? { "www-authenticate": 'Basic realm="plurnk-token"' } : {}),
            ...this.#corsHeaders("POST, OPTIONS"),
        });
        res.end(body);
    }

    async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const pathname = new URL(req.url ?? "/", "http://listener").pathname;
        const isCallbackRoute = this.#hostsLocalCallback
            && (pathname === AUTH_CALLBACK_PATH
                || pathname.startsWith(`${AUTH_CALLBACK_PATH}/`)
                || pathname === AUTH_CALLBACK_SCRIPT_PATH
                || pathname.startsWith(`${AUTH_CALLBACK_SCRIPT_PATH}/`));
        if (this.#stopping) {
            writeHttpProblem(
                res,
                authProblem("service-stopping", 503, "The service is shutting down.", { stage: "shutdown", retryable: true }),
                isCallbackRoute ? { "cache-control": "no-store" } : this.#corsHeaders(),
            );
            return;
        }
        if (isCallbackRoute) {
            await this.#serveCallback(req, res, pathname);
            return;
        }
        if (req.method === "OPTIONS") {
            const methods = pathname === TOKEN_PATH ? "POST, OPTIONS" : "GET, HEAD, OPTIONS";
            res.writeHead(204, {
                "cache-control": "no-store",
                ...this.#corsHeaders(methods),
            });
            res.end();
            return;
        }
        if (this.#hostsClientMetadata && pathname === CLIENT_METADATA_PATH) {
            this.#serveClientMetadata(req, res);
            return;
        }
        if (this.#opts.hostsJwks && pathname === JWKS_PATH) {
            await this.#serveJwks(req, res);
            return;
        }
        if (this.#opts.hostsWagTokenEndpoint && pathname === AS_METADATA_PATH) {
            this.#serveAsMetadata(req, res);
            return;
        }
        if (this.#opts.hostsWagTokenEndpoint && pathname === TOKEN_PATH) {
            await this.#serveTokenExchange(req, res);
            return;
        }
        if (!this.#opts.authenticates || pathname !== PROTECTED_RESOURCE_PATH) {
            writeHttpProblem(
                res,
                authProblem("route-not-found", 404, "The requested HTTP route does not exist.", { stage: "routing", retryable: false }),
                this.#corsHeaders(),
            );
            return;
        }
        if (req.method !== "GET" && req.method !== "HEAD") {
            writeHttpProblem(
                res,
                authProblem("method-not-allowed", 405, "Only GET, HEAD, and OPTIONS are supported on protected resource metadata.", { stage: "routing", retryable: false }),
                { ...this.#corsHeaders(), allow: "GET, HEAD, OPTIONS" },
            );
            return;
        }

        const resourceOrigin = this.#resourceOrigin(req);
        const authorizationServers = [
            ...(this.#opts.issuer.length > 0 ? [this.#opts.issuer] : []),
            ...(this.#opts.hostsWagTokenEndpoint && resourceOrigin.length > 0 && this.#opts.issuer !== resourceOrigin
                ? [resourceOrigin]
                : []),
        ];
        const metadata = {
            resource: resourceOrigin,
            authorization_servers: authorizationServers,
            scopes_supported: this.#opts.scopes,
            bearer_methods_supported: ["header"],
            resource_name: "Plurnk",
            ...(this.#opts.clientId.length > 0 ? { client_id: this.#opts.clientId } : {}),
            ...(this.#opts.issuer.length > 0
                ? { redirect_uri: this.#opts.callbackUrl.length > 0 ? this.#opts.callbackUrl : `${resourceOrigin}/auth/callback` }
                : {}),
        };
        const body = JSON.stringify(metadata);
        res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "content-length": Buffer.byteLength(body),
            "cache-control": "no-store",
            ...this.#corsHeaders(),
        });
        res.end(req.method === "HEAD" ? undefined : body);
    }
}
