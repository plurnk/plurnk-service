import {
    Problems,
    buildCorsHeaders,
    discoverAuthorizationServerMetadata,
    resolvePublicOrigin,
    type ProblemDetails,
    type RequestHeaders,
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
import { resolveModuleOptions, type ModuleOptions, type ResolvedModuleOptions } from "./config.ts";

export type { ModuleOptions } from "./config.ts";

export type AuthSetupSeam = Pick<ModuleSetupSeam, "credentials" | "httpAddress">;
export type AuthPort = Pick<ApplicationPort, "credentials" | "httpAddress" | "registerHttpRoute">;

const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
const METADATA_MOUNTS = [PROTECTED_RESOURCE_PATH] as const;
const LOCAL_CALLBACK_MOUNTS = [PROTECTED_RESOURCE_PATH, AUTH_CALLBACK_SCRIPT_PATH, AUTH_CALLBACK_PATH] as const;

const authProblem = (code: string, status: number, detail: string, extensions: Readonly<Record<string, unknown>> = {}): ProblemDetails =>
    Problems.create("auth:http", code, status, detail, extensions);

// {§auth-oauth} — optional OIDC / OAuth 2.1 resource-server module.
export default class Module implements DaemonModule<AuthSetupSeam, AuthPort> {
    readonly #opts: ResolvedModuleOptions;
    readonly #hostsLocalCallback: boolean;
    #verifierPromise: Promise<OidcVerifier> | null = null;
    #tokenOriginPromise: Promise<string | null> | null = null;
    readonly #inFlight = new InFlightTracker();
    #listener!: AuthSetupSeam["httpAddress"];
    #started = false;
    #stopping = false;
    readonly mounts: readonly string[];

    private constructor(options: ModuleOptions) {
        this.#opts = resolveModuleOptions(options);
        this.#hostsLocalCallback = this.#opts.authenticates && this.#opts.callbackUrl.length === 0;
        this.mounts = Object.freeze(
            !this.#opts.authenticates
                ? []
                : this.#hostsLocalCallback
                    ? [...LOCAL_CALLBACK_MOUNTS]
                    : [...METADATA_MOUNTS],
        );
    }

    static create(options: ModuleOptions = {}): Module {
        return new Module(options);
    }

    // Defer loading `OidcVerifier` (`jose`) until bearer verification actually runs (#1578).
    #loadVerifier(): Promise<OidcVerifier> {
        if (this.#verifierPromise === null) {
            const pending = import("./OidcVerifier.ts").then(({ default: Verifier }) => new Verifier({
                issuer: this.#opts.issuer,
                audience: this.#opts.audience,
                allowedUsers: this.#opts.allowedUsers,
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
        if (this.#opts.authenticates) {
            seam.credentials.publish({
                issuer: (req) => this.#resourceOrigin(req),
                authorizationServer: this.#opts.issuer,
                scopesSupported: this.#opts.scopes,
                verify: async (token) => (await this.#loadVerifier()).verify(token),
            });
        }
    }

    start(seam: AuthPort): void {
        if (this.#started) throw new Error("Auth Module is already started.");
        if (!this.#opts.authenticates) {
            this.#started = true;
            return;
        }
        this.#listener = () => seam.httpAddress();
        const route = (req: IncomingMessage, res: ServerResponse): Promise<void> =>
            this.#inFlight.track(this.#route(req, res));
        for (const prefix of this.mounts) seam.registerHttpRoute(prefix, route);
        this.#started = true;
        this.#stopping = false;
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

    #resourceOrigin(req: RequestHeaders = { headers: {} }): string {
        return resolvePublicOrigin(req, this.#listener());
    }

    #corsHeaders(): Record<string, string> {
        return buildCorsHeaders(this.#opts.allowOrigin, {
            methods: "GET, HEAD, OPTIONS",
            allowHeaders: "authorization, accept",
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
            res.writeHead(204, {
                "cache-control": "no-store",
                ...this.#corsHeaders(),
            });
            res.end();
            return;
        }
        if (pathname !== PROTECTED_RESOURCE_PATH) {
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
        const metadata = {
            resource: resourceOrigin,
            authorization_servers: [this.#opts.issuer],
            scopes_supported: this.#opts.scopes,
            bearer_methods_supported: ["header"],
            resource_name: "Plurnk",
            ...(this.#opts.clientId.length > 0 ? { client_id: this.#opts.clientId } : {}),
            redirect_uri: this.#opts.callbackUrl.length > 0 ? this.#opts.callbackUrl : `${resourceOrigin}/auth/callback`,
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
