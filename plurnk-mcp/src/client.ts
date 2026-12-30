import { isAbsolute } from "node:path";
import {
    OAuthClientFlowError,
    OAuthError,
    UnauthorizedError,
    SdkHttpError,
    ProtocolError,
    METHOD_NOT_FOUND,
    ClientCredentialsProvider,
    StreamableHTTPClientTransport,
    auth,
    createFetchWithInit,
    type AuthProvider,
    type CallToolResult,
    type Client,
    type ClientCapabilities,
    type CompleteRequest,
    type CompleteResult,
    type DiscoverResult,
    type FetchLike,
    type GetPromptResult,
    type OAuthClientProvider,
    type Progress,
    type ReadResourceResult,
    type Request,
    type RequestMethod,
    type RequestOptions,
    type ResultTypeMap,
    type StandardSchemaV1,
    type Tool,
} from "@modelcontextprotocol/client";
import {
    getDefaultEnvironment,
} from "@modelcontextprotocol/client/stdio";
import { StdioWatchdog, WatchdogStdioTransport } from "./stdioWatchdog.ts";
import {
    SkillsClient,
    type DirectoryResource,
    type Skill,
    type SkillFile,
} from "@modelcontextprotocol/client/ext/skills";
import { CallToolRequestParamsSchema, GetPromptRequestParamsSchema, ReadResourceRequestParamsSchema } from "@modelcontextprotocol/core";
import { skillsCapabilityOf } from "@modelcontextprotocol/core/ext/skills";
import {
    isRecord,
    type McpServerDefinition,
    type WorkloadIdentityFace,
} from "@plurnk/plurnk-contracts";
import {
    GuardBlockedError,
    ResponseTooLargeError,
    activeTraceContext,
    isPublicUrl,
    limitResponseBytes,
    matchesHostPatterns,
    outboundFetch,
} from "@plurnk/plurnk-meta";
import packageJson from "../package.json" with { type: "json" };
import { ErrorDetail } from "@plurnk/plurnk-execs";
import PreparationDiagnostics, { type PreparationDiagnostic } from "./PreparationDiagnostics.ts";
import {
    connectTimeoutMs,
    eventsPollFloorMs,
    expandReferences,
    maxResponseBytes,
    requestTimeoutMs,
    retryPacing,
} from "./config.ts";
import {
    driveEventSubscription,
    eventsCapabilityOf,
    listServerEvents,
    pollServerEvents,
    streamServerEvents,
    subscribeServerWebhook,
    unsubscribeServerWebhook,
    type EventOccurrence,
    type EventTypeDescriptor,
    type PollEventsParams,
    type PollEventsResult,
    type StreamEventHandlers,
    type StreamEventsErrorPayload,
    type StreamEventsParams,
    type SubscribeWebhookParams,
    type SubscribeWebhookResult,
    type UnsubscribeWebhookParams,
} from "./events.ts";
import { readDefinition } from "./definition.ts";
import {
    INPUT_REQUIRED_MAX_ROUNDS,
    runInputRequiredRequest,
    type ClientInteractionHandler,
    type SamplingHandler,
} from "./inputRequired.ts";
import InteractiveOAuthProvider, { OAuthGrant } from "./oauth.ts";
import ExtensionChannel from "./extensionChannel.ts";
import { assertHeaderDeclarations, mcpRoutingHeaderValue } from "./protocolHeaders.ts";
import {
    MCP_EMA_EXTENSION_ID,
    MCP_OAUTH_CLIENT_CREDENTIALS_EXTENSION_ID,
    MCP_PROTOCOL_VERSION,
    staticClientCapabilities,
} from "./protocol.ts";
import {
    EmaAuthProvider,
    runWithEmaCatalogBootstrap,
} from "./ema.ts";
import Subscriptions from "./subscriptions.ts";
import {
    callToolWithTasks,
    driveServerTask,
    serverSupportsTasks,
} from "./tasks.ts";
import {
    WagAuthProvider,
    currentMcpCaller,
    currentWagCallerSubject,
    runWithMcpCaller,
    runWithWagCaller,
} from "./wag.ts";

// A request leg's params are proved by the protocol's schema and forwarded whole: the continuation state an
// input-required round appends rides beside the fields the schema names ({§mcp-host-composition}).
const CALL_TOOL_PARAMS = CallToolRequestParamsSchema.loose();
const READ_RESOURCE_PARAMS = ReadResourceRequestParamsSchema.loose();
const GET_PROMPT_PARAMS = GetPromptRequestParamsSchema.loose();

// {§mcp-authority} — capability source: the modern discover result when the
// server offered it, else the legacy initialize result the SDK already folded.
const serverCapabilities = (client: Client): DiscoverResult["capabilities"] | undefined =>
    client.getDiscoverResult()?.capabilities
    ?? client.getServerCapabilities();

export interface ServerCatalog {
    readonly protocolVersion: string;
    readonly server: ReturnType<Client["getServerVersion"]>;
    // {§mcp-configuration} — the initialize result's orientation essay;
    // its first sentence is the last server-summary tier.
    readonly instructions?: string;
    readonly capabilities: DiscoverResult["capabilities"];
    readonly tools: Awaited<ReturnType<Client["listTools"]>>["tools"];
    readonly resources: Awaited<ReturnType<Client["listResources"]>>["resources"];
    readonly resourceTemplates: Awaited<ReturnType<Client["listResourceTemplates"]>>["resourceTemplates"];
    readonly prompts: Awaited<ReturnType<Client["listPrompts"]>>["prompts"];
    readonly skills?: readonly Skill[];
    readonly events?: readonly EventTypeDescriptor[];
    readonly unsupportedLists: readonly string[];
}

interface ResolvedStdioDefinition {
    readonly type: "stdio";
    readonly command: string;
    readonly args: string[];
    readonly cwd: string;
    readonly env: Record<string, string>;
}

interface ResolvedHttpDefinition {
    readonly type: "streamable-http";
    readonly url: string;
    readonly headers?: Record<string, string>;
    readonly authProvider?: AuthProvider | OAuthClientProvider;
    readonly oauthProvider?: InteractiveOAuthProvider;
    readonly wagProvider?: WagAuthProvider;
    readonly emaProvider?: EmaAuthProvider;
    readonly cachePartition: string;
    // {§oauth-client-credentials} — the connection advertises the extension
    // capability only when its definition holds a client-credentials grant.
    readonly clientCredentials?: boolean;
    // {§mcp-ema} — advertised only when its definition configures enterprise-managed authorization.
    readonly enterpriseManaged?: boolean;
}

type ResolvedDefinition = ResolvedStdioDefinition | ResolvedHttpDefinition;

export interface ServerConnectionOptions {
    readonly alias?: string;
    // {§oauth-continuation} Callback supplied by the client, never persisted configuration; it begins a new grant.
    readonly oauthRedirectUrl?: string;
    // {§oauth-continuation} The alias's accepted sign-in, which a connection without a client's callback carries.
    readonly oauthGrant?: OAuthGrant;
    // {§oauth-continuation} Per-subject workspace OAuth isolation when daemon authentication is active.
    readonly oauthGrantSubject?: string;
    readonly subjectScopedOAuth?: boolean;
    readonly resolveSubjectOAuthGrant?: (subject: string) => Promise<OAuthGrant | undefined>;
    // {§mcp-ema} Enforce authenticated caller principal ID tokens at runtime when daemon authentication is active.
    readonly requireCallerPrincipal?: boolean;
    // {§mcp-module} Exact admitted environment, separate from reference resolution.
    readonly environment?: NodeJS.ProcessEnv;
    // {§mcp-configuration} Isolated environment used for `${NAME}` expansion (defaults to `environ` when omitted).
    readonly expansionEnv?: NodeJS.ProcessEnv;
    // {§mcp-configuration} Host-owned cwd when the definition does not select one.
    readonly cwd?: string;
    // {§mcp-configuration} Enforce public-address SSRF, TLS, and host-allowlist checks on every outbound HTTP and OAuth hop.
    readonly publicOnly?: boolean;
    readonly httpsOnly?: boolean;
    readonly allowedHosts?: readonly string[] | null;
    readonly tracePropagation?: boolean;
    readonly resident?: boolean;
    readonly interact?: ClientInteractionHandler;
    readonly sample?: SamplingHandler;
    readonly onResourceUpdated?: (uri: string, meta?: Readonly<Record<string, unknown>>) => void;
    readonly onCatalogChanged?: (error: Error | null) => void;
    readonly onInfrastructureError?: (error: Error) => void;
    // {§mcp-host-composition} A request was refused for want of a sign-in the definition does not configure.
    readonly onAuthorizationRequired?: () => void;
    // {§mcp-transports} Optional shared workspace stdio watchdog supervisor.
    readonly watchdog?: StdioWatchdog;
    // {§mcp-wag} Daemon workload identity signer and default workload subject (`agent/<provider_identity>`).
    readonly workloadIdentity?: () => WorkloadIdentityFace | null;
    readonly defaultWorkloadSubject?: string;
}

export type { ClientInteractionHandler };

const message = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

// The first error of a type anywhere in a cause chain or aggregate.
export const causeOf = <T>(error: unknown, type: abstract new (...args: never[]) => T, seen = new Set<unknown>()): T | undefined => {
    if (error === null || typeof error !== "object" || seen.has(error)) return undefined;
    seen.add(error);
    if (error instanceof type) return error;
    for (const inner of error instanceof AggregateError ? error.errors : []) {
        const found = causeOf(inner, type, seen);
        if (found !== undefined) return found;
    }
    return causeOf((error as { cause?: unknown }).cause, type, seen);
};

const errorsOf = (error: unknown): unknown[] =>
    error instanceof AggregateError ? [...error.errors] : [error];

// {§oauth-client-credentials} — a rejected client-credentials grant is an
// authorization fact, never a generic unavailability.
export const isClientCredentialsRejection = (error: unknown): boolean => errorsOf(error).some((candidate) => {
    let current: unknown = candidate;
    while (current !== undefined && current !== null) {
        if (
            OAuthError.isInstance(current) ||
            UnauthorizedError.isInstance(current) ||
            OAuthClientFlowError.isInstance(current)
        ) {
            return true;
        }
        current = current instanceof Error ? current.cause : undefined;
    }
    return false;
});

// {§mcp-transports} Protocol headers are transport-owned; application authentication is not.
const clientOwnedHeader = (name: string): boolean =>
    ["accept", "content-type", "last-event-id"].includes(name.toLowerCase()) || name.toLowerCase().startsWith("mcp-");

const resolveDefinition = (
    source: McpServerDefinition,
    environ: NodeJS.ProcessEnv,
    {
        alias = "mcp",
        cwd: defaultCwd,
        oauthRedirectUrl,
        oauthGrant,
        workloadIdentity,
        defaultWorkloadSubject,
        requireCallerPrincipal,
    }: ServerConnectionOptions,
): ResolvedDefinition => {
    const definition = readDefinition(source, alias);
    const field = `MCP server '${alias}'`;
    if (definition.type === "stdio") {
        const expand = (value: string): string => expandReferences(value, environ, field);
        const cwd = definition.cwd === undefined ? defaultCwd : expand(definition.cwd);
        if (cwd === undefined || !isAbsolute(cwd)) throw new TypeError(`${field} requires an absolute working directory from its definition or host.`);
        return {
            type: "stdio",
            command: definition.command,
            args: (definition.args ?? []).map(expand),
            cwd,
            env: Object.fromEntries(Object.entries(definition.env ?? {}).map(([name, value]) => [name, expand(value)])),
        };
    }

    const configured = Object.entries(definition.headers ?? {}).filter(([name]) => !clientOwnedHeader(name));
    const headers = configured.length === 0 ? undefined : Object.fromEntries(configured.map(([name, value]) => [name, expandReferences(value, environ, `${field}.headers.${name}`)]));
    const url = definition.url;
    const authorization = definition.authorization;
    const configuredRedirect = authorization?.type === "oauth" ? authorization.redirectUrl : undefined;
    const redirectUrl = configuredRedirect ?? oauthRedirectUrl;
    // {§oauth-continuation} A client's callback begins a new grant; any other connection carries the alias's accepted one, or
    // begins one at the redirect the definition configures.
    const grant = oauthRedirectUrl === undefined && oauthGrant !== undefined
        ? oauthGrant
        : redirectUrl === undefined ? undefined : new OAuthGrant(redirectUrl);
    if ((authorization === undefined || authorization.type === "oauth") && grant === undefined) {
        return {
            type: "streamable-http",
            url,
            ...(headers === undefined ? {} : { headers }),
            cachePartition: "anonymous",
        };
    }
    if (authorization?.type === "bearer") {
        const tokenField = `${field}.authorization.token`;
        const token = expandReferences(authorization.token, environ, tokenField);
        if (token.length === 0) throw new Error(`${tokenField} resolved empty.`);
        return {
            type: "streamable-http",
            url,
            ...(headers === undefined ? {} : { headers }),
            authProvider: { token: async () => token },
            cachePartition: `bearer:${authorization.token}`,
        };
    }
    if (authorization?.type === "client-credentials") {
        const secret = expandReferences(authorization.clientSecret, environ, `${field}.clientSecret`);
        if (secret.length === 0) throw new Error(`${field}.clientSecret resolved empty.`);
        return {
            type: "streamable-http",
            url,
            ...(headers === undefined ? {} : { headers }),
            clientCredentials: true,
            // oxlint-disable-next-line typescript/no-deprecated -- {§oauth-client-credentials} keeps `issuer` optional; without one the SDK's unbound overload, which it deprecates, is the declared behaviour
            authProvider: new ClientCredentialsProvider({
                clientId: authorization.clientId,
                clientSecret: secret,
                // {§oauth-client-credentials} — a declared issuer binds the static
                // credential to that authorization server (SEP-2352); absent, the
                // SDK's legacy no-binding behaviour applies.
                ...(authorization.issuer === undefined ? {} : { expectedIssuer: authorization.issuer }),
                ...(authorization.scope === undefined ? {} : { scope: authorization.scope }),
            }),
            cachePartition: `client:${authorization.clientId}`,
        };
    }
    if (authorization?.type === "wag") {
        const wagProvider = new WagAuthProvider({
            alias,
            serverUrl: url,
            ...(authorization.scope === undefined ? {} : { scope: authorization.scope }),
            ...(authorization.issuer === undefined ? {} : { expectedIssuer: authorization.issuer }),
            ...(authorization.audience === undefined ? {} : { audience: authorization.audience }),
            defaultSubject: defaultWorkloadSubject ?? "agent/service",
            getWorkloadIdentity: workloadIdentity ?? (() => null),
        });
        return {
            type: "streamable-http",
            url,
            ...(headers === undefined ? {} : { headers }),
            authProvider: wagProvider,
            wagProvider,
            cachePartition: `wag:${authorization.audience ?? authorization.issuer ?? url}`,
        };
    }
    if (authorization?.type === "enterprise-managed") {
        let idpClientSecret: string | undefined;
        if (authorization.idpClientSecret !== undefined) {
            idpClientSecret = expandReferences(authorization.idpClientSecret, environ, `${field}.idpClientSecret`);
            if (idpClientSecret.length === 0) throw new Error(`${field}.idpClientSecret resolved empty.`);
        }
        let clientSecret: string | undefined;
        if (authorization.clientSecret !== undefined) {
            clientSecret = expandReferences(authorization.clientSecret, environ, `${field}.clientSecret`);
            if (clientSecret.length === 0) throw new Error(`${field}.clientSecret resolved empty.`);
        }
        let fallbackIdToken: string | undefined;
        if (authorization.idToken !== undefined) {
            fallbackIdToken = expandReferences(authorization.idToken, environ, `${field}.idToken`);
            if (fallbackIdToken.length === 0) throw new Error(`${field}.idToken resolved empty.`);
        }
        const emaProvider = new EmaAuthProvider({
            alias,
            serverUrl: url,
            idpIssuer: authorization.idpIssuer,
            idpClientId: authorization.idpClientId,
            ...(idpClientSecret === undefined ? {} : { idpClientSecret }),
            clientId: authorization.clientId,
            ...(clientSecret === undefined ? {} : { clientSecret }),
            ...(fallbackIdToken === undefined ? {} : { fallbackIdToken }),
            ...(authorization.issuer === undefined ? {} : { expectedIssuer: authorization.issuer }),
            ...(authorization.scope === undefined ? {} : { scope: authorization.scope }),
            ...(requireCallerPrincipal === true ? { requireCallerPrincipal: true } : {}),
        });
        return {
            type: "streamable-http",
            url,
            ...(headers === undefined ? {} : { headers }),
            enterpriseManaged: true,
            authProvider: emaProvider,
            emaProvider,
            cachePartition: `ema:${authorization.idpIssuer}:${authorization.clientId}`,
        };
    }
    // {§oauth-continuation} — the registration and tokens are the grant's, which outlives this connection; the PKCE
    // verifier and callback state are this provider's. All of it is process memory.
    const oauthProvider = new InteractiveOAuthProvider({
        grant: grant!,
        redirectConfigured: configuredRedirect !== undefined,
        ...(authorization?.scope === undefined ? {} : { scope: authorization.scope }),
        ...(authorization?.issuer === undefined ? {} : { issuer: authorization.issuer }),
        ...(authorization?.type === "oauth" && authorization.authorizationParams !== undefined
            ? { authorizationParams: authorization.authorizationParams }
            : {}),
        ...(authorization?.clientMetadataUrl !== undefined ? { clientMetadataUrl: authorization.clientMetadataUrl } : {}),
        ...(authorization?.clientId !== undefined && authorization.clientSecret !== undefined
            ? { clientId: authorization.clientId, clientSecret: expandReferences(authorization.clientSecret, environ, `${field}.clientSecret`) }
            : {}),
    });
    const cachePartition = authorization?.clientMetadataUrl !== undefined
        ? `oauth:cimd:${authorization.clientMetadataUrl}`
        : authorization?.clientId !== undefined
            ? `oauth:client:${authorization.clientId}`
            : "oauth:dynamic";
    return {
        type: "streamable-http",
        url,
        ...(headers === undefined ? {} : { headers }),
        authProvider: oauthProvider,
        oauthProvider,
        cachePartition,
    };
};

// {§mcp-configuration} — an outbound HTTP or OAuth hop violated operator TLS or host policy.
export class McpPolicyBlockedError extends Error {
    readonly code: "mcp-url-forbidden" | "mcp-host-forbidden";
    readonly url: string;
    readonly recovery?: string;

    constructor(
        code: "mcp-url-forbidden" | "mcp-host-forbidden",
        url: string,
        detail: string,
        recovery?: string,
    ) {
        super(detail);
        this.name = "McpPolicyBlockedError";
        this.code = code;
        this.url = url;
        this.recovery = recovery;
    }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// The SDK re-wraps a transport failure without keeping it as a cause, so each HTTP transport's refused
// redirect, policy block, or oversize error is kept beside it for the connection failure to carry.
const refusedRedirects = new WeakMap<StreamableHTTPClientTransport, McpRedirectError>();
const refusedPublicUrls = new WeakMap<StreamableHTTPClientTransport, Error>();
const transportRefusal = (transport: StreamableHTTPClientTransport): Error | undefined => {
    const blocked: Error | undefined = refusedPublicUrls.get(transport);
    return blocked ?? refusedRedirects.get(transport);
};
// The fetch each HTTP transport authorizes through, as the SDK composes it, for a sign-in this host starts itself.
const authorizationFetches = new WeakMap<StreamableHTTPClientTransport, FetchLike>();

const openTransport = (
    definition: ResolvedDefinition,
    environment: NodeJS.ProcessEnv = getDefaultEnvironment(),
    policy: {
        readonly enforcePublicOnly?: boolean;
        readonly enforceHttpsOnly?: boolean;
        readonly allowedHosts?: readonly string[] | null;
        readonly maxBytes?: number;
        readonly tracePropagation?: boolean;
        readonly watchdog: StdioWatchdog;
        readonly bindWagFetch?: boolean;
        readonly bindEmaFetch?: boolean;
    },
): WatchdogStdioTransport | StreamableHTTPClientTransport => {
    if (definition.type === "streamable-http") {
        const requestInit = definition.headers === undefined ? undefined : { headers: definition.headers };
        const enforcePublicOnly = policy.enforcePublicOnly === true;
        const enforceHttpsOnly = policy.enforceHttpsOnly === true;
        const allowedHosts = policy.allowedHosts ?? null;
        const maxBytes = policy.maxBytes ?? -1;
        const permittedProtocols = enforceHttpsOnly ? ["https:"] : ["http:", "https:"];
        const transportFetch: FetchLike = async (url, init) => {
            refusedRedirects.delete(transport);
            const targetHref = String(url);
            if (enforceHttpsOnly) {
                let protocol = "";
                try {
                    protocol = new URL(targetHref).protocol;
                } catch {
                    protocol = "";
                }
                if (protocol !== "https:") {
                    const blocked = new McpPolicyBlockedError(
                        "mcp-url-forbidden",
                        targetHref,
                        "Plain HTTP is forbidden by operator MCP policy.",
                        "Use an https:// URL.",
                    );
                    if (!refusedPublicUrls.has(transport)) refusedPublicUrls.set(transport, blocked);
                    throw blocked;
                }
            }
            if (allowedHosts !== null && !matchesHostPatterns(targetHref, allowedHosts)) {
                const blocked = new McpPolicyBlockedError(
                    "mcp-host-forbidden",
                    targetHref,
                    "Target host is outside the operator's MCP host policy.",
                );
                if (!refusedPublicUrls.has(transport)) refusedPublicUrls.set(transport, blocked);
                throw blocked;
            }
            // {§mcp-configuration} — enforce the shared public-address SSRF guard before every MCP and OAuth hop.
            // Kept sticky across SDK fallback probes until the enclosing operation completes.
            if (enforcePublicOnly && !(await isPublicUrl(targetHref, { protocols: permittedProtocols }))) {
                const blocked = new GuardBlockedError(targetHref);
                if (!refusedPublicUrls.has(transport)) refusedPublicUrls.set(transport, blocked);
                throw blocked;
            }
            const body = typeof init?.body === "string"
                ? (() => {
                    try {
                        return JSON.parse(init.body) as unknown;
                    } catch {
                        return undefined;
                    }
                })()
                : undefined;
            const request = body !== null && typeof body === "object" && !Array.isArray(body)
                ? body as { method?: unknown; params?: { taskId?: unknown; name?: unknown } }
                : undefined;
            let sent = init;
            const activeTrace = policy.tracePropagation === true ? activeTraceContext() : undefined;
            const method = String(request?.method);
            const routingName =
                ["tasks/get", "tasks/update", "tasks/cancel"].includes(method)
                && typeof request?.params?.taskId === "string"
                    ? request.params.taskId
                    : ["events/poll", "events/stream", "events/subscribe", "events/unsubscribe"].includes(method)
                        && typeof request?.params?.name === "string"
                        ? request.params.name
                        : undefined;
            if (routingName !== undefined || activeTrace !== undefined) {
                const headers = new Headers(init?.headers);
                if (routingName !== undefined) {
                    headers.set("Mcp-Name", mcpRoutingHeaderValue(routingName));
                }
                if (activeTrace !== undefined) {
                    if (!headers.has("traceparent")) headers.set("traceparent", activeTrace.traceparent);
                    if (activeTrace.tracestate !== undefined && !headers.has("tracestate")) {
                        headers.set("tracestate", activeTrace.tracestate);
                    }
                }
                sent = { ...init, headers };
            }
            // {§mcp-transports} — configured headers never reach another origin: no
            // redirect is followed, and a redirected endpoint fails naming where it pointed.
            let response: Response;
            try {
                response = await outboundFetch(url, {
                    ...sent,
                    redirect: "manual",
                    ...(enforcePublicOnly ? { publicOnly: true } : {}),
                });
            } catch (err) {
                if (err instanceof GuardBlockedError && !refusedPublicUrls.has(transport)) {
                    refusedPublicUrls.set(transport, err);
                }
                throw err;
            }
            if (REDIRECT_STATUSES.has(response.status)) {
                const location = response.headers.get("location");
                await response.body?.cancel();
                const refused = new McpRedirectError(targetHref, location === null ? null : new URL(location, targetHref).href);
                refusedRedirects.set(transport, refused);
                throw refused;
            }
            return limitResponseBytes(response, maxBytes, targetHref);
        };
        const transport: StreamableHTTPClientTransport = new StreamableHTTPClientTransport(
            new URL(definition.url),
            {
                ...(requestInit === undefined ? {} : { requestInit }),
                ...(definition.authProvider === undefined
                    ? {}
                    : { authProvider: definition.authProvider }),
                fetch: transportFetch,
            },
        );
        const boundFetch = createFetchWithInit(transportFetch, requestInit);
        authorizationFetches.set(transport, boundFetch);
        if (policy.bindWagFetch !== false) {
            definition.wagProvider?.bindFetch(boundFetch);
        }
        if (policy.bindEmaFetch !== false) {
            definition.emaProvider?.bindFetch(boundFetch);
        }
        return transport;
    }
    // {§mcp-transports} — stdio servers spawn through the per-workspace multiplexed
    // parent-death watchdog supervisor: each real server runs detached (own process group)
    // and the supervisor group-kills all supervised trees (grandchildren included) when
    // the daemon dies by ANY path, including SIGKILL where close() never runs.
    const mergedEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...environment, ...definition.env })) {
        if (typeof value === "string") mergedEnv[key] = value;
    }
    return new WatchdogStdioTransport(policy.watchdog, {
        command: definition.command,
        args: definition.args,
        cwd: definition.cwd,
        stderr: "pipe",
        env: mergedEnv,
    });
};

// {§mcp-authority} — a catalog is complete or it is an error. The SDK's aggregating list
// walk (`listTools`, `listResources`, `listResourceTemplates`, `listPrompts`) stops silently when a
// server hands back a cursor it already handed back, then drops `nextCursor` and caches the partial
// aggregate as if it were whole. This client watches the pages the SDK requests and refuses the page
// that repeats a cursor, so a non-converging server fails the listing loudly and nothing partial is
// published or cached. Pagination, caching, and the page cap stay the SDK's.
const LIST_COLLECTIONS = new Map([
    ["tools/list", "tools"],
    ["resources/list", "resources"],
    ["resources/templates/list", "resourceTemplates"],
    ["prompts/list", "prompts"],
    ["skills/list", "skills"],
]);

class CatalogNonConvergenceError extends Error {
    readonly method: string;
    readonly cursor: string;
    constructor(method: string, cursor: string) {
        super(`${method}: server pagination did not converge; cursor ${JSON.stringify(cursor)} was returned twice, so the catalog is incomplete`);
        this.name = "CatalogNonConvergenceError";
        this.method = method;
        this.cursor = cursor;
    }
}

class CatalogClient extends ExtensionChannel {
    // Cursors the server has returned in the current walk of each list method; a walk begins at
    // the SDK's cursorless first page.
    readonly #returned = new Map<string, Set<string>>();
    readonly #unsupported = new Set<string>();

    constructor(...args: ConstructorParameters<typeof Client>) {
        super(...args);
        // {§mcp-transports} — retain listed definitions so callTool scans them on both legs
        // and refuses invalid declarations with HeaderDeclarationError rather than proceeding unlisted.
        Object.defineProperty(this, "_excludeInvalidXMcpHeaderTools", { value: () => {} });
    }

    get unsupportedLists(): readonly string[] {
        return [...this.#unsupported].toSorted();
    }

    override request<M extends RequestMethod>(request: { method: M; params?: Record<string, unknown> }, options?: RequestOptions): Promise<ResultTypeMap[M]>;
    override request<T extends StandardSchemaV1>(request: Request, resultSchema: T, options?: RequestOptions): Promise<StandardSchemaV1.InferOutput<T>>;
    override async request(...args: unknown[]): Promise<unknown> {
        const sent: unknown = args[0];
        const method = isRecord(sent) && typeof sent.method === "string" ? sent.method : undefined;
        const cursor = isRecord(sent) && isRecord(sent.params) ? sent.params.cursor : undefined;
        const collection = method === undefined ? undefined : LIST_COLLECTIONS.get(method);
        let result: unknown;
        try {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the SDK's overloaded request is forwarded verbatim with the caller's arguments
            result = await (super.request as unknown as (...inner: unknown[]) => Promise<unknown>)(...args);
        } catch (error) {
            // {§mcp-authority} — never turn a later-page error into a partial success.
            if (
                collection === undefined || method === undefined
                || cursor !== undefined
                || !ProtocolError.isInstance(error) || error.code !== METHOD_NOT_FOUND
            ) throw error;
            this.#unsupported.add(method);
            return { resultType: "complete", [collection]: [], ttlMs: 0, cacheScope: "private" };
        }
        if (collection === undefined || method === undefined) return result;
        this.#unsupported.delete(method);
        if (cursor === undefined) this.#returned.set(method, new Set());
        const returned = this.#returned.get(method) ?? new Set<string>();
        this.#returned.set(method, returned);
        const next = isRecord(result) ? result.nextCursor : undefined;
        if (typeof next !== "string") return result;
        if (next === cursor || returned.has(next)) throw new CatalogNonConvergenceError(method, next);
        returned.add(next);
        return result;
    }
}

// {§mcp-transports} — an HTTP endpoint answered with a redirect, which plurnk never follows.
export class McpRedirectError extends Error {
    readonly url: string;
    readonly location: string | null;

    constructor(url: string, location: string | null) {
        super(`MCP endpoint ${url} redirected${location === null ? "" : ` to ${location}`}; plurnk follows no redirect, so the server's url must be the endpoint itself.`);
        this.name = "McpRedirectError";
        this.url = url;
        this.location = location;
    }
}

// {§mcp-host-composition} The sentence each surface refuses a request awaiting a sign-in with.
export const awaitsSignIn = (server: string): string =>
    `MCP server '${server}' awaits the operator's sign-in; the request was not completed.`;

export class AuthorizationRequiredError extends Error {
    readonly authorizationUrl: string | undefined;

    constructor(authorizationUrl?: string, cause?: unknown) {
        super("MCP server requires authorization.", { cause });
        this.name = "AuthorizationRequiredError";
        this.authorizationUrl = authorizationUrl;
    }
}

interface OpenClient {
    readonly client: CatalogClient;
    readonly skills: SkillsClient;
    readonly transport: WatchdogStdioTransport | StreamableHTTPClientTransport;
    readonly extensions: ExtensionChannel | null;
    readonly protocolVersion: string;
    readonly subscriptions: Subscriptions;
}

const openClient = async (
    serverName: string,
    definition: ResolvedDefinition,
    environ: NodeJS.ProcessEnv,
    options: ServerConnectionOptions,
    transport: WatchdogStdioTransport | StreamableHTTPClientTransport,
): Promise<OpenClient> => {
    const changed = (error?: Error): void => options.onCatalogChanged?.(error ?? null);
    const clientInfo = {
        name: packageJson.name,
        version: packageJson.version,
    };
    // {§mcp-authority} — static advertisement derives from the
    // capability matrix by construction; the conditional client-credentials
    // extension ({§oauth-client-credentials}) is added only on connections
    // that actually hold a client-credentials definition.
    const matrixCapabilities = staticClientCapabilities();
    const clientCapabilities = {
        ...matrixCapabilities,
        ...(options.sample === undefined ? {} : { sampling: {} }),
        extensions: {
            ...matrixCapabilities.extensions,
            ...(definition.type === "streamable-http" && definition.clientCredentials === true
                ? { [MCP_OAUTH_CLIENT_CREDENTIALS_EXTENSION_ID]: {} }
                : {}),
            ...(definition.type === "streamable-http" && definition.enterpriseManaged === true
                ? { [MCP_EMA_EXTENSION_ID]: {} }
                : {}),
        },
    } satisfies ClientCapabilities;
    const client = new CatalogClient(
        clientInfo,
        {
            capabilities: clientCapabilities,
            versionNegotiation: {
                mode: "auto",
            },
            inputRequired: {
                autoFulfill: false,
                maxRounds: INPUT_REQUIRED_MAX_ROUNDS,
            },
            listChanged: {
                tools: {
                    autoRefresh: false,
                    onChanged: (error) => changed(error ?? undefined),
                },
                resources: {
                    autoRefresh: false,
                    onChanged: (error) => changed(error ?? undefined),
                },
                prompts: {
                    autoRefresh: false,
                    onChanged: (error) => changed(error ?? undefined),
                },
            },
            ...(definition.type === "streamable-http"
                ? { cachePartition: definition.cachePartition }
                : {}),
        },
    );
    client.onerror = (error): void => options.onInfrastructureError?.(error);
    if (options.sample !== undefined) {
        client.setRequestHandler("sampling/createMessage", (request, ctx) =>
            options.sample!(request.params, ctx.mcpReq.signal));
    }
    if (options.onResourceUpdated !== undefined) {
        client.setNotificationHandler("notifications/resources/updated", (notification) => {
            options.onResourceUpdated!(
                notification.params.uri,
                isRecord(notification.params._meta) ? notification.params._meta : undefined,
            );
        });
    }
    try {
        await client.connect(transport, {
            timeout: connectTimeoutMs(environ),
        });
    } catch (failure) {
        const refused = transport instanceof StreamableHTTPClientTransport
            ? transportRefusal(transport)
            : undefined;
        const cause = refused ?? failure;
        const authorization = definition.type === "streamable-http"
            ? definition.oauthProvider?.takeAuthorization()
            : undefined;
        let closeFailure: unknown;
        try {
            await client.close();
        } catch (error) {
            closeFailure = error;
        }
        if (authorization !== undefined) {
            throw new AuthorizationRequiredError(
                authorization.url?.href,
                closeFailure === undefined ? cause : new AggregateError([cause, closeFailure]),
            );
        }
        if (closeFailure === undefined && definition.type === "streamable-http"
            && definition.authProvider === undefined
            && !Object.keys(definition.headers ?? {}).some((name) => name.toLowerCase() === "authorization")
            && cause instanceof SdkHttpError && cause.status === 401) {
            throw new AuthorizationRequiredError(undefined, cause);
        }
        if (closeFailure !== undefined) {
            throw new AggregateError(
                [cause, closeFailure],
                `MCP ${MCP_PROTOCOL_VERSION} connection and cleanup failed.`,
            );
        }
        if (cause instanceof GuardBlockedError || cause instanceof McpPolicyBlockedError || cause instanceof ResponseTooLargeError) {
            throw cause;
        }
        throw new Error(`MCP ${MCP_PROTOCOL_VERSION} connection failed.`, { cause });
    }
    // {§mcp-authority} — negotiate-and-degrade. The pinned revision is the host's
    // own wire authority: a modern pinned server with a discover result gets the
    // complete extension wire. Anything the SDK negotiated below it is an
    // ordinary MCP server — standard tool/resource/prompt surface from its
    // initialize result, no discover identity, no tasks, no extension channel.
    const era = client.getProtocolEra();
    const negotiated = client.getNegotiatedProtocolVersion() ?? "";
    const discover = client.getDiscoverResult();
    const modern = era === "modern" && negotiated === MCP_PROTOCOL_VERSION && discover !== undefined;
    const tasksSupported = serverSupportsTasks(discover?.capabilities ?? client.getServerCapabilities());
    const subscriptions = new Subscriptions(client, {
        timeout: requestTimeoutMs(environ),
        retry: retryPacing(environ),
        tasks: tasksSupported,
        resident: options.resident === true,
        onError: options.onInfrastructureError,
    });
    if (modern) {
        client.onEventsListChanged(() => changed());
    }
    if (modern && (options.sample !== undefined || options.interact !== undefined)) {
        client.onTaskNotification((notification) => {
            void driveServerTask(notification, {
                server: serverName,
                interact: options.interact,
                sample: options.sample,
                timeout: requestTimeoutMs(environ),
                channel: client,
                subscriptions,
            }).catch((cause: unknown) => {
                options.onInfrastructureError?.(cause instanceof Error ? cause : new Error(String(cause)));
            });
        });
    }
    return {
        client,
        skills: new SkillsClient(client, { skipInvalid: true }),
        transport,
        extensions: modern ? client : null,
        protocolVersion: negotiated,
        subscriptions,
    };
};

export default class ServerConnection {
    readonly #alias: string;
    readonly #definition: McpServerDefinition;
    readonly #resolved: ResolvedDefinition;
    readonly #environ: NodeJS.ProcessEnv;
    readonly #options: ServerConnectionOptions;
    readonly #diagnostics: PreparationDiagnostics;
    #client: Promise<OpenClient> | undefined;
    readonly #wagSubjectClients = new Map<string, Promise<OpenClient>>();
    readonly #emaSubjectClients = new Map<string, Promise<OpenClient>>();
    readonly #oauthSubjectClients = new Map<
        string,
        {
            readonly grant: OAuthGrant;
            readonly oauthProvider?: InteractiveOAuthProvider;
            readonly client: Promise<OpenClient>;
        }
    >();
    #pendingAuthorization: {
        readonly transport: StreamableHTTPClientTransport;
        readonly provider: InteractiveOAuthProvider;
        readonly authorizationUrl: string;
        readonly standaloneTransport: boolean;
    } | undefined;
    #openingTransport: WatchdogStdioTransport | StreamableHTTPClientTransport | undefined;
    #ownedWatchdog: StdioWatchdog | undefined;
    readonly #requests = new Set<Promise<void>>();
    readonly #passiveRequests = new Set<Promise<void>>();
    readonly #abort = new AbortController();
    #closure: Promise<void> | undefined;
    #closed = false;

    constructor(
        definition: McpServerDefinition,
        environ: NodeJS.ProcessEnv = process.env,
        options: ServerConnectionOptions = {},
    ) {
        this.#alias = options.alias ?? "mcp";
        this.#definition = readDefinition(definition, this.#alias);
        const expansionEnv = options.expansionEnv ?? environ;
        this.#resolved = resolveDefinition(this.#definition, expansionEnv, { ...options, alias: this.#alias });
        this.#environ = environ;
        this.#options = options;
        const symbolic = JSON.stringify(definition);
        const references = Object.entries(expansionEnv).flatMap(([name, value]) =>
            value !== undefined && (symbolic.includes(`\${${name}}`) || symbolic.includes(`\${env:${name}}`))
                ? [value]
                : [],
        );
        const values = this.#resolved.type === "stdio"
            ? [...Object.values(options.environment ?? getDefaultEnvironment()), ...Object.values(this.#resolved.env), ...this.#resolved.args]
            : [...Object.values(this.#resolved.headers ?? {}), new URL(this.#resolved.url).username, new URL(this.#resolved.url).password];
        this.#diagnostics = new PreparationDiagnostics([...references, ...values.filter((value): value is string => value !== undefined)], ErrorDetail.limit());
    }

    get alias(): string {
        return this.#alias;
    }

    get definition(): McpServerDefinition {
        return structuredClone(this.#definition);
    }

    get activeRequests(): number {
        return this.#requests.size;
    }

    get authorizationUrl(): string | null {
        return this.#pendingAuthorization?.authorizationUrl ?? null;
    }

    // {§oauth-continuation} The grant this connection presents, or begins.
    get oauthGrant(): OAuthGrant | undefined {
        return this.#resolved.type === "streamable-http" ? this.#resolved.oauthProvider?.grant : undefined;
    }

    preparationDiagnostic(cause: unknown): PreparationDiagnostic {
        return this.#diagnostics.describe(cause);
    }

    #shouldPropagateTrace(): boolean {
        if (this.#options.tracePropagation !== undefined) return this.#options.tracePropagation;
        if (this.#resolved.type === "stdio") return true;
        return this.#environ.PLURNK_MCP_TRACE_PROPAGATION === "1";
    }

    #watchdog(): StdioWatchdog {
        if (this.#options.watchdog !== undefined) return this.#options.watchdog;
        this.#ownedWatchdog ??= new StdioWatchdog();
        return this.#ownedWatchdog;
    }

    async #open(): Promise<OpenClient> {
        if (this.#closed) throw new Error(`MCP server '${this.#alias}' connection is closed.`);
        if (this.#pendingAuthorization !== undefined) {
            throw new AuthorizationRequiredError(this.#pendingAuthorization.authorizationUrl);
        }
        if (this.#client !== undefined) return this.#client;
        let transport: WatchdogStdioTransport | StreamableHTTPClientTransport | undefined;
        const pending = (async () => {
            const definition = this.#resolved;
            if (this.#closed) throw new Error(`MCP server '${this.#alias}' connection is closed.`);
            transport = openTransport(definition, this.#options.environment, {
                enforcePublicOnly: this.#options.publicOnly === true,
                enforceHttpsOnly: this.#options.httpsOnly === true,
                allowedHosts: this.#options.allowedHosts ?? null,
                ...(definition.type === "streamable-http" ? { maxBytes: maxResponseBytes(this.#environ) } : {}),
                tracePropagation: this.#shouldPropagateTrace(),
                watchdog: this.#watchdog(),
            });
            if (transport instanceof WatchdogStdioTransport && transport.stderr !== null) {
                transport.stderr.on("data", (chunk: Buffer) => this.#diagnostics.write(chunk));
                transport.stderr.pipe(process.stderr, { end: false });
            }
            this.#openingTransport = transport;
            return openClient(this.#alias, definition, this.#environ, this.#options, transport);
        })().catch((cause: unknown) => {
            if (
                cause instanceof AuthorizationRequiredError
                && cause.authorizationUrl !== undefined
                && this.#resolved.type === "streamable-http"
                && this.#resolved.oauthProvider !== undefined
                && transport instanceof StreamableHTTPClientTransport
            ) {
                this.#pendingAuthorization = {
                    transport,
                    provider: this.#resolved.oauthProvider,
                    authorizationUrl: cause.authorizationUrl,
                    standaloneTransport: true,
                };
            }
            if (this.#client === pending) this.#client = undefined;
            throw cause;
        }).finally(() => {
            if (this.#openingTransport === transport) this.#openingTransport = undefined;
        });
        this.#client = pending;
        return pending;
    }

    #isSubjectScopedOAuth(): boolean {
        return (
            this.#options.subjectScopedOAuth === true &&
            this.#resolved.type === "streamable-http" &&
            this.#definition.type === "streamable-http" &&
            (this.#definition.authorization === undefined || this.#definition.authorization.type === "oauth") &&
            !Object.keys(this.#definition.headers ?? {}).some((name) => name.toLowerCase() === "authorization")
        );
    }

    async #openForCaller(allowCatalogPrimary = false): Promise<{
        readonly opened: OpenClient;
        readonly secondarySubject?: string;
    }> {
        if (this.#isSubjectScopedOAuth()) {
            const hasPrimaryOAuth =
                (this.#definition.type === "streamable-http" && this.#definition.authorization?.type === "oauth") ||
                (this.#resolved.type === "streamable-http" && this.#resolved.oauthProvider !== undefined);
            const callerSubject = currentMcpCaller()?.principalSubject;
            if (callerSubject === undefined) {
                if (allowCatalogPrimary || !hasPrimaryOAuth) {
                    return { opened: await this.#open() };
                }
                throw new AuthorizationRequiredError();
            }
            if (hasPrimaryOAuth && callerSubject === this.#options.oauthGrantSubject) {
                return { opened: await this.#open() };
            }
            const grant = await this.#options.resolveSubjectOAuthGrant?.(callerSubject);
            if (grant === undefined || !grant.signedIn) {
                if (!hasPrimaryOAuth) {
                    return { opened: await this.#open() };
                }
                throw new AuthorizationRequiredError();
            }
            const existing = this.#oauthSubjectClients.get(callerSubject);
            if (existing !== undefined) {
                if (existing.grant === grant) {
                    return { opened: await existing.client, secondarySubject: callerSubject };
                }
                this.#oauthSubjectClients.delete(callerSubject);
                void existing.client.then(
                    async ({ client: connected, subscriptions }) => {
                        await subscriptions.retire();
                        await connected.close();
                    },
                    () => undefined,
                );
            }
            const expansionEnv = this.#options.expansionEnv ?? this.#environ;
            const subjectDef = resolveDefinition(this.#definition, expansionEnv, {
                ...this.#options,
                alias: this.#alias,
                oauthRedirectUrl: undefined,
                oauthGrant: grant,
            });
            const pending = (async () => {
                if (this.#closed) throw new Error(`MCP server '${this.#alias}' connection is closed.`);
                const transport = openTransport(subjectDef, this.#options.environment, {
                    enforcePublicOnly: this.#options.publicOnly === true,
                    enforceHttpsOnly: this.#options.httpsOnly === true,
                    allowedHosts: this.#options.allowedHosts ?? null,
                    maxBytes: maxResponseBytes(this.#environ),
                    tracePropagation: this.#shouldPropagateTrace(),
                    watchdog: this.#watchdog(),
                });
                return openClient(this.#alias, subjectDef, this.#environ, this.#options, transport);
            })().catch((cause: unknown) => {
                if (this.#oauthSubjectClients.get(callerSubject)?.client === pending) {
                    this.#oauthSubjectClients.delete(callerSubject);
                }
                throw cause;
            });
            this.#oauthSubjectClients.set(callerSubject, {
                grant,
                ...(subjectDef.type === "streamable-http" && subjectDef.oauthProvider !== undefined
                    ? { oauthProvider: subjectDef.oauthProvider }
                    : {}),
                client: pending,
            });
            while (this.#oauthSubjectClients.size > 32) {
                const oldestKey = this.#oauthSubjectClients.keys().next().value;
                if (oldestKey === undefined || oldestKey === callerSubject) break;
                const evicted = this.#oauthSubjectClients.get(oldestKey);
                this.#oauthSubjectClients.delete(oldestKey);
                void evicted?.client.then(
                    async ({ client: connected, subscriptions }) => {
                        await subscriptions.retire();
                        await connected.close();
                    },
                    () => undefined,
                );
            }
            return { opened: await pending, secondarySubject: callerSubject };
        }

        const primary = await this.#open();
        if (
            this.#resolved.type === "streamable-http"
            && this.#resolved.emaProvider !== undefined
            && primary.transport instanceof StreamableHTTPClientTransport
            && primary.transport.sessionId !== undefined
        ) {
            const caller = currentMcpCaller();
            const callerSubject = caller?.principalSubject;
            if (callerSubject === undefined || callerSubject === this.#resolved.emaProvider.bootstrapSubject) {
                return { opened: primary };
            }
            const existing = this.#emaSubjectClients.get(callerSubject);
            if (existing !== undefined) {
                return { opened: await existing };
            }
            const definition = this.#resolved;
            const callerSnapshot = { ...caller };
            const pending = runWithMcpCaller(callerSnapshot, async () => {
                if (this.#closed) throw new Error(`MCP server '${this.#alias}' connection is closed.`);
                const transport = openTransport(definition, this.#options.environment, {
                    enforcePublicOnly: this.#options.publicOnly === true,
                    enforceHttpsOnly: this.#options.httpsOnly === true,
                    allowedHosts: this.#options.allowedHosts ?? null,
                    maxBytes: maxResponseBytes(this.#environ),
                    tracePropagation: this.#shouldPropagateTrace(),
                    watchdog: this.#watchdog(),
                    bindEmaFetch: false,
                });
                return openClient(this.#alias, definition, this.#environ, this.#options, transport);
            }).catch((cause: unknown) => {
                if (this.#emaSubjectClients.get(callerSubject) === pending) {
                    this.#emaSubjectClients.delete(callerSubject);
                }
                throw cause;
            });
            this.#emaSubjectClients.set(callerSubject, pending);
            while (this.#emaSubjectClients.size > 32) {
                const oldestKey = this.#emaSubjectClients.keys().next().value;
                if (oldestKey === undefined || oldestKey === callerSubject) break;
                const evicted = this.#emaSubjectClients.get(oldestKey);
                this.#emaSubjectClients.delete(oldestKey);
                void evicted?.then(
                    async ({ client: connected, subscriptions }) => {
                        await subscriptions.retire();
                        await connected.close();
                    },
                    () => undefined,
                );
            }
            return { opened: await pending };
        }
        if (
            this.#resolved.type !== "streamable-http"
            || this.#resolved.wagProvider === undefined
            || !(primary.transport instanceof StreamableHTTPClientTransport)
            || primary.transport.sessionId === undefined
        ) {
            return { opened: primary };
        }
        const callerSubject = currentWagCallerSubject();
        if (callerSubject === undefined || callerSubject === this.#resolved.wagProvider.defaultSubject) {
            return { opened: primary };
        }
        const existing = this.#wagSubjectClients.get(callerSubject);
        if (existing !== undefined) {
            return { opened: await existing };
        }
        const definition = this.#resolved;
        const pending = runWithWagCaller(callerSubject, async () => {
            if (this.#closed) throw new Error(`MCP server '${this.#alias}' connection is closed.`);
            const transport = openTransport(definition, this.#options.environment, {
                enforcePublicOnly: this.#options.publicOnly === true,
                enforceHttpsOnly: this.#options.httpsOnly === true,
                allowedHosts: this.#options.allowedHosts ?? null,
                maxBytes: maxResponseBytes(this.#environ),
                tracePropagation: this.#shouldPropagateTrace(),
                watchdog: this.#watchdog(),
                bindWagFetch: false,
            });
            return openClient(this.#alias, definition, this.#environ, this.#options, transport);
        }).catch((cause: unknown) => {
            if (this.#wagSubjectClients.get(callerSubject) === pending) {
                this.#wagSubjectClients.delete(callerSubject);
            }
            throw cause;
        });
        this.#wagSubjectClients.set(callerSubject, pending);
        while (this.#wagSubjectClients.size > 32) {
            const oldestKey = this.#wagSubjectClients.keys().next().value;
            if (oldestKey === undefined || oldestKey === callerSubject) break;
            const evicted = this.#wagSubjectClients.get(oldestKey);
            this.#wagSubjectClients.delete(oldestKey);
            void evicted?.then(
                async ({ client: connected, subscriptions }) => {
                    await subscriptions.retire();
                    await connected.close();
                },
                () => undefined,
            );
        }
        return { opened: await pending };
    }

    async connect(): Promise<Client> {
        return (await this.#open()).client;
    }

    // {§oauth-continuation} A server whose catalog answers anonymously challenges no connection, so the SDK never
    // starts its authorization; a sign-in the client begins starts it here, as the transport would on a challenge.
    async beginAuthorization(): Promise<string | undefined> {
        const resolved = this.#resolved;
        if (resolved.type !== "streamable-http" || resolved.oauthProvider === undefined) {
            throw new Error(`MCP server '${this.#alias}' has no interactive OAuth sign-in.`);
        }
        const opened = await this.#open();
        if (!(opened.transport instanceof StreamableHTTPClientTransport)) {
            throw new Error(`MCP server '${this.#alias}' is not connected over Streamable HTTP.`);
        }
        let result: Awaited<ReturnType<typeof auth>>;
        refusedPublicUrls.delete(opened.transport);
        try {
            result = await auth(resolved.oauthProvider, {
                serverUrl: new URL(resolved.url),
                fetchFn: authorizationFetches.get(opened.transport),
            });
        } catch (cause) {
            throw transportRefusal(opened.transport) ?? cause;
        }
        if (result === "AUTHORIZED") return undefined;
        const authorizationUrl = resolved.oauthProvider.takeAuthorization()?.url;
        if (authorizationUrl === undefined) throw new Error("OAuth authorization redirected without an authorization URL.");
        this.#pendingAuthorization = {
            transport: opened.transport,
            provider: resolved.oauthProvider,
            authorizationUrl: authorizationUrl.href,
            standaloneTransport: false,
        };
        return authorizationUrl.href;
    }

    async finishAuthorization(callbackUrl: string): Promise<void> {
        const pending = this.#pendingAuthorization;
        if (pending === undefined) {
            throw new Error(`MCP server '${this.#alias}' has no pending OAuth authorization.`);
        }
        const callback = new URL(callbackUrl);
        const expected = new URL(pending.provider.redirectUrl);
        if (
            callback.protocol !== expected.protocol
            || callback.host !== expected.host
            || callback.pathname !== expected.pathname
        ) {
            throw new Error("OAuth callback URL does not match the configured redirect URL.");
        }
        pending.provider.assertCallbackState(callback);
        refusedPublicUrls.delete(pending.transport);
        try {
            await pending.transport.finishAuth(callback.searchParams);
        } catch (cause) {
            throw transportRefusal(pending.transport) ?? cause;
        }
        this.#pendingAuthorization = undefined;
    }

    async #request<T>(
        run: (opened: OpenClient, signal: AbortSignal) => Promise<T>,
        owner?: AbortSignal,
        requestOpts?: { readonly allowCatalogPrimary?: boolean; readonly passive?: boolean },
    ): Promise<T> {
        const settled = Promise.withResolvers<void>();
        const tracker = requestOpts?.passive === true ? this.#passiveRequests : this.#requests;
        tracker.add(settled.promise);
        const signal = owner === undefined ? this.#abort.signal : AbortSignal.any([owner, this.#abort.signal]);
        try {
            signal.throwIfAborted();
            const allowCatalog = requestOpts?.allowCatalogPrimary === true;
            const { opened, secondarySubject } = await runWithEmaCatalogBootstrap(
                allowCatalog,
                () => this.#openForCaller(allowCatalog),
            );
            signal.throwIfAborted();
            try {
                return await runWithEmaCatalogBootstrap(allowCatalog, () => run(opened, signal));
            } catch (cause) {
                // A nested request already took its authorization and said so.
                if (cause instanceof AuthorizationRequiredError) throw cause;
                if (secondarySubject !== undefined) {
                    const secondaryEntry = this.#oauthSubjectClients.get(secondarySubject);
                    const secondaryAuth = secondaryEntry?.oauthProvider?.takeAuthorization();
                    const secondaryRefused = secondaryAuth !== undefined || this.#refusedUnsigned(cause) !== null;
                    if (secondaryRefused) {
                        this.#oauthSubjectClients.delete(secondarySubject);
                        if (secondaryEntry !== undefined) {
                            secondaryEntry.grant.currentTokens = undefined;
                            secondaryEntry.grant.notifyChange();
                            void secondaryEntry.client.then(
                                async ({ client: connected, subscriptions }) => {
                                    await subscriptions.retire();
                                    await connected.close();
                                },
                                () => undefined,
                            );
                        }
                        throw new AuthorizationRequiredError(secondaryAuth?.url?.href, cause);
                    }
                    throw cause;
                }
                const authorization = this.#takeAuthorization(opened, cause) ?? this.#refusedUnsigned(cause);
                if (authorization !== null) {
                    this.#options.onAuthorizationRequired?.();
                    throw authorization;
                }
                throw cause;
            }
        } finally {
            tracker.delete(settled.promise);
            settled.resolve();
        }
    }

    // {§mcp-host-composition} A request the server refused with HTTP 401, on a definition that configures no credential
    // of its own, awaits a sign-in exactly as a challenge at connection does.
    #refusedUnsigned(cause: unknown): AuthorizationRequiredError | null {
        if (this.#resolved.type !== "streamable-http") return null;
        const configured = (this.#resolved.authProvider !== undefined && this.#resolved.oauthProvider === undefined)
            || Object.keys(this.#resolved.headers ?? {}).some((name) => name.toLowerCase() === "authorization");
        if (configured) return null;
        const refused = causeOf(cause, SdkHttpError)?.status === 401 || causeOf(cause, UnauthorizedError) !== undefined;
        return refused ? new AuthorizationRequiredError(undefined, cause) : null;
    }

    #takeAuthorization(opened: OpenClient, cause: unknown): AuthorizationRequiredError | null {
        if (
            this.#resolved.type !== "streamable-http"
            || this.#resolved.oauthProvider === undefined
            || !(opened.transport instanceof StreamableHTTPClientTransport)
        ) {
            return null;
        }
        const authorization = this.#resolved.oauthProvider.takeAuthorization();
        if (authorization === undefined) return null;
        // {§oauth-continuation} The grant no longer answers, and no client waits at its redirect.
        const authorizationUrl = authorization.url;
        if (authorizationUrl === undefined) return new AuthorizationRequiredError(undefined, cause);
        this.#pendingAuthorization = {
            transport: opened.transport,
            provider: this.#resolved.oauthProvider,
            authorizationUrl: authorizationUrl.href,
            standaloneTransport: false,
        };
        return new AuthorizationRequiredError(authorizationUrl.href, cause);
    }

    async #list<T>(
        run: (client: CatalogClient, options: RequestOptions, skills: SkillsClient) => Promise<T>,
        owner?: AbortSignal,
    ): Promise<T> {
        return this.#request(async ({ client, skills }, signal) => {
            const timeout = connectTimeoutMs(this.#environ);
            const settled = new AbortController();
            // {§mcp-authority}: one bound across parallel lists and every SDK pagination leg.
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout), settled.signal]);
            try {
                return await run(client, { signal: deadline, timeout, maxTotalTimeout: timeout }, skills);
            } finally {
                settled.abort();
            }
        }, owner, { allowCatalogPrimary: true });
    }

    async tools(signal?: AbortSignal): Promise<Tool[]> {
        return this.#list(async (client, options) => {
            if (serverCapabilities(client)?.tools === undefined) return [];
            const { tools } = await client.listTools(undefined, options);
            return tools;
        }, signal);
    }

    async catalog(signal?: AbortSignal): Promise<ServerCatalog> {
        return this.#list(async (client, options, skillsClient) => {
            // {§mcp-authority} — the discover result is the modern identity and
            // capability source; a legacy server's initialize result supplies the
            // same facts at its negotiated revision.
            const capabilities = serverCapabilities(client) ?? {};
            const hasSkills = capabilities.resources !== undefined && skillsCapabilityOf(capabilities) !== undefined;
            const hasEvents = eventsCapabilityOf(capabilities) !== undefined;
            const [tools, resources, resourceTemplates, prompts, skills, events] = await Promise.all([
                capabilities.tools === undefined
                    ? Promise.resolve([])
                    : client.listTools(undefined, options).then((result) => result.tools),
                capabilities.resources === undefined
                    ? Promise.resolve([])
                    : client.listResources(undefined, options).then((result) => result.resources),
                capabilities.resources === undefined
                    ? Promise.resolve([])
                    : client.listResourceTemplates(undefined, options)
                        .then((result) => result.resourceTemplates),
                capabilities.prompts === undefined
                    ? Promise.resolve([])
                    : client.listPrompts(undefined, options).then((result) => result.prompts),
                !hasSkills
                    ? Promise.resolve([])
                    : skillsClient.list(undefined, options).then((result) => result.skills),
                !hasEvents
                    ? Promise.resolve([])
                    : listServerEvents(client, {
                          timeout: connectTimeoutMs(this.#environ),
                          signal: options.signal,
                          onWarning: (msg) => this.#options.onInfrastructureError?.(new Error(msg)),
                      }),
            ]);
            return {
                protocolVersion: client.getNegotiatedProtocolVersion() ?? "",
                server: client.getServerVersion(),
                instructions: client.getInstructions(),
                capabilities,
                tools,
                resources,
                resourceTemplates,
                prompts,
                skills,
                ...(hasEvents ? { events } : {}),
                unsupportedLists: client.unsupportedLists,
            };
        }, signal);
    }

    async resources(signal?: AbortSignal): Promise<{
        resources: ServerCatalog["resources"];
        resourceTemplates: ServerCatalog["resourceTemplates"];
    }> {
        return this.#list(async (client, options) => {
            if (serverCapabilities(client)?.resources === undefined) {
                return { resources: [], resourceTemplates: [] };
            }
            const [resources, resourceTemplates] = await Promise.all([
                client.listResources(undefined, options)
                    .then((result) => result.resources),
                client.listResourceTemplates(undefined, options)
                    .then((result) => result.resourceTemplates),
            ]);
            return { resources, resourceTemplates };
        }, signal);
    }

    async prompts(signal?: AbortSignal): Promise<ServerCatalog["prompts"]> {
        return this.#list(async (client, options) => {
            if (serverCapabilities(client)?.prompts === undefined) return [];
            return (await client.listPrompts(undefined, options)).prompts;
        }, signal);
    }

    async skills(signal?: AbortSignal): Promise<Skill[]> {
        return this.#list(async (client, options, skillsClient) => {
            const capabilities = serverCapabilities(client);
            if (capabilities?.resources === undefined || skillsCapabilityOf(capabilities) === undefined) return [];
            return (await skillsClient.list(undefined, options)).skills;
        }, signal);
    }

    async listEvents(signal?: AbortSignal): Promise<EventTypeDescriptor[]> {
        return this.#list(async (client, options) => {
            const capabilities = serverCapabilities(client);
            if (eventsCapabilityOf(capabilities) === undefined) return [];
            return listServerEvents(client, {
                timeout: connectTimeoutMs(this.#environ),
                signal: options.signal,
                onWarning: (msg) => this.#options.onInfrastructureError?.(new Error(msg)),
            });
        }, signal);
    }

    async pollEvents(
        params: PollEventsParams,
        descriptor?: EventTypeDescriptor,
        signal?: AbortSignal,
    ): Promise<PollEventsResult> {
        return this.#request(async ({ extensions }, requestSignal) => {
            if (extensions === null) {
                throw new Error("MCP events require a modern protocol connection.");
            }
            return pollServerEvents(extensions, descriptor, params, {
                timeout: requestTimeoutMs(this.#environ),
                pollFloorMs: eventsPollFloorMs(this.#environ),
                signal: requestSignal,
            });
        }, signal);
    }

    async streamEvents(
        params: StreamEventsParams,
        handlers: StreamEventHandlers,
        descriptor?: EventTypeDescriptor,
        signal?: AbortSignal,
        options?: { readonly reconnect?: boolean },
    ): Promise<void> {
        return this.#request(async ({ extensions }, requestSignal) => {
            if (extensions === null) {
                throw new Error("MCP events require a modern protocol connection.");
            }
            return streamServerEvents(extensions, descriptor, params, handlers, {
                retry: retryPacing(this.#environ),
                signal: requestSignal,
                reconnect: options?.reconnect,
                refreshDescriptor: async () => (await this.listEvents(requestSignal)).find((e) => e.name === params.name),
            });
        }, signal);
    }

    // {§mcp-events} {§mcp-event-watch}
    async driveEvent(args: {
        readonly descriptor: EventTypeDescriptor;
        readonly arguments?: Readonly<Record<string, unknown>>;
        readonly cursor?: string | null;
        readonly maxAgeMs?: number;
        readonly signal?: AbortSignal;
        readonly passive?: boolean;
        readonly onEvent: (event: EventOccurrence) => void | Promise<void>;
        readonly onError?: (error: StreamEventsErrorPayload) => void;
        readonly onTerminated?: (error: StreamEventsErrorPayload) => void;
    }): Promise<void> {
        return this.#request(async ({ extensions }, requestSignal) => {
            if (extensions === null) {
                throw new Error("MCP events require a modern protocol connection.");
            }
            return driveEventSubscription({
                channel: extensions,
                descriptor: args.descriptor,
                arguments: args.arguments,
                cursor: args.cursor,
                maxAgeMs: args.maxAgeMs,
                timeout: requestTimeoutMs(this.#environ),
                pollFloorMs: eventsPollFloorMs(this.#environ),
                retry: retryPacing(this.#environ),
                signal: requestSignal,
                onEvent: args.onEvent,
                onError: args.onError,
                onTerminated: args.onTerminated,
                refreshDescriptor: async () =>
                    (await this.listEvents(requestSignal)).find((e) => e.name === args.descriptor.name),
            });
        }, args.signal, args.passive === true ? { passive: true } : undefined);
    }

    async subscribeWebhook(
        params: SubscribeWebhookParams,
        descriptor?: EventTypeDescriptor,
        signal?: AbortSignal,
    ): Promise<SubscribeWebhookResult> {
        return this.#request(async ({ extensions }, requestSignal) => {
            if (extensions === null) {
                throw new Error("MCP events require a modern protocol connection.");
            }
            return subscribeServerWebhook(extensions, descriptor, params, {
                timeout: requestTimeoutMs(this.#environ),
                signal: requestSignal,
            });
        }, signal);
    }

    async unsubscribeWebhook(
        params: UnsubscribeWebhookParams,
        descriptor?: EventTypeDescriptor,
        signal?: AbortSignal,
    ): Promise<void> {
        return this.#request(async ({ extensions }, requestSignal) => {
            if (extensions === null) {
                throw new Error("MCP events require a modern protocol connection.");
            }
            return unsubscribeServerWebhook(extensions, descriptor, params, {
                timeout: requestTimeoutMs(this.#environ),
                signal: requestSignal,
            });
        }, signal);
    }

    async getSkill(uri: string, signal?: AbortSignal): Promise<Skill> {
        return this.#request(async ({ skills }, requestSignal) =>
            (await skills.get(uri, this.#requestOptions(requestSignal))).skill, signal);
    }

    async readSkill(skill: Skill, ref?: string, signal?: AbortSignal): Promise<SkillFile> {
        return this.#request(async ({ skills }, requestSignal) =>
            skills.read(skill, ref, this.#requestOptions(requestSignal)), signal);
    }

    async readSkillDirectory(
        uri: string,
        signal?: AbortSignal,
    ): Promise<{ readonly directoryRead: boolean; readonly resources: readonly DirectoryResource[] }> {
        return this.#request(async ({ skills }, requestSignal) => {
            if (!skills.directoryRead) return { directoryRead: false, resources: [] };
            const { resources } = await skills.readDirectory(uri, this.#requestOptions(requestSignal));
            return { directoryRead: true, resources };
        }, signal);
    }

    #buildRequestMeta(meta?: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> | undefined {
        const activeTrace = this.#shouldPropagateTrace() ? activeTraceContext() : undefined;
        if (activeTrace === undefined) return meta;
        return {
            traceparent: activeTrace.traceparent,
            ...(activeTrace.tracestate !== undefined ? { tracestate: activeTrace.tracestate } : {}),
            ...meta,
        };
    }

    async callTool(
        name: string,
        args: Record<string, unknown>,
        signal?: AbortSignal,
        onProgress?: (progress: Progress) => void,
        interact?: ClientInteractionHandler,
        toolDefinition?: Tool,
        meta?: Readonly<Record<string, unknown>>,
    ): Promise<CallToolResult> {
        return this.#request(async ({ client, subscriptions, extensions }, requestSignal) => {
            const effectiveMeta = this.#buildRequestMeta(meta);
            const timeout = requestTimeoutMs(this.#environ);
            // {§mcp-transports} — the definition is scanned before either leg; an invalid declaration
            // refuses the call here and nothing reaches the transport.
            const listed = async (): Promise<Tool | undefined> => (await this.tools(requestSignal))
                .find((candidate) => candidate.name === name);
            if (serverSupportsTasks(serverCapabilities(client))) {
                const tool = toolDefinition ?? await listed();
                if (tool === undefined) {
                    throw new Error(`MCP server '${this.#alias}' did not list tool '${name}'.`);
                }
                assertHeaderDeclarations(tool);
                return callToolWithTasks({
                    server: this.#alias,
                    name,
                    args,
                    tool,
                    signal: requestSignal,
                    onProgress,
                    interact: interact ?? this.#options.interact,
                    sample: this.#options.sample,
                    meta: effectiveMeta,
                    timeout,
                    channel: extensions ?? (() => { throw new Error("MCP tasks channel absent on a non-modern connection."); })(),
                    subscriptions,
                });
            }
            // The direct leg never waits on a failed listing ({§mcp-authority}): a definition at hand is
            // scanned, and a call with none to scan proceeds as it always has, with no routing headers.
            const tool = toolDefinition ?? await listed().catch(() => {
                requestSignal.throwIfAborted();
                return undefined;
            });
            if (tool !== undefined) assertHeaderDeclarations(tool);
            return runInputRequiredRequest<CallToolResult>({
                server: this.#alias,
                operation: "tools/call",
                originalParams: {
                    name,
                    arguments: args,
                    ...(effectiveMeta === undefined ? {} : { _meta: effectiveMeta }),
                },
                signal: requestSignal,
                interact: interact ?? this.#options.interact,
                sample: this.#options.sample,
                meta: effectiveMeta,
                onProgress,
                timeout,
                requestLeg: (params, options) => client.callTool(
                    CALL_TOOL_PARAMS.parse(params),
                    { ...options, ...(tool === undefined ? {} : { toolDefinition: tool }) },
                ),
            });
        }, signal);
    }

    async readResource(
        uri: string,
        signal?: AbortSignal,
        interact?: ClientInteractionHandler,
        meta?: Readonly<Record<string, unknown>>,
    ): Promise<ReadResourceResult> {
        return this.#request(async ({ client, subscriptions }, requestSignal) => {
            const effectiveMeta = this.#buildRequestMeta(meta);
            const releaseSelection = !subscriptions.hasResource(uri)
                ? await subscriptions.selectResource(uri, requestSignal)
                : undefined;
            try {
                return await runInputRequiredRequest<ReadResourceResult>({
                    server: this.#alias,
                    operation: "resources/read",
                    originalParams: {
                        uri,
                        ...(effectiveMeta === undefined ? {} : { _meta: effectiveMeta }),
                    },
                    signal: requestSignal,
                    interact: interact ?? this.#options.interact,
                    sample: this.#options.sample,
                    meta: effectiveMeta,
                    timeout: requestTimeoutMs(this.#environ),
                    requestLeg: (params, options, retry) => client.readResource(
                        READ_RESOURCE_PARAMS.parse(params),
                        this.#resolved.type === "streamable-http"
                            && (this.#resolved.wagProvider !== undefined || this.#resolved.emaProvider !== undefined)
                            ? { ...options, cacheMode: "bypass" }
                            : retry
                              ? { ...options, cacheMode: "refresh" }
                              : options,
                    ),
                });
            } catch (error) {
                releaseSelection?.();
                throw error;
            }
        }, signal);
    }

    async getPrompt(
        name: string,
        args: Record<string, string> | undefined,
        signal?: AbortSignal,
        interact?: ClientInteractionHandler,
        meta?: Readonly<Record<string, unknown>>,
    ): Promise<GetPromptResult> {
        return this.#request(async ({ client }, requestSignal) => {
            const effectiveMeta = this.#buildRequestMeta(meta);
            return runInputRequiredRequest<GetPromptResult>({
                server: this.#alias,
                operation: "prompts/get",
                originalParams: {
                    name,
                    ...(args === undefined ? {} : { arguments: args }),
                    ...(effectiveMeta === undefined ? {} : { _meta: effectiveMeta }),
                },
                signal: requestSignal,
                interact: interact ?? this.#options.interact,
                sample: this.#options.sample,
                meta: effectiveMeta,
                timeout: requestTimeoutMs(this.#environ),
                requestLeg: (params, options) => client.getPrompt(
                    GET_PROMPT_PARAMS.parse(params),
                    options,
                ),
            });
        }, signal);
    }

    async complete(
        params: CompleteRequest["params"],
        signal?: AbortSignal,
    ): Promise<CompleteResult> {
        return this.#request(async ({ client }, requestSignal) => client.complete(
            params,
            this.#requestOptions(requestSignal),
        ), signal);
    }

    #requestOptions(
        signal?: AbortSignal,
        onProgress?: (progress: Progress) => void,
    ): {
        signal?: AbortSignal;
        timeout: number;
        maxTotalTimeout: number;
        onprogress?: (progress: Progress) => void;
    } {
        const timeout = requestTimeoutMs(this.#environ);
        return {
            signal,
            timeout,
            maxTotalTimeout: timeout,
            ...(onProgress === undefined ? {} : { onprogress: onProgress }),
        };
    }

    async deselectResource(uri: string): Promise<boolean> {
        if (this.#closed || this.#client === undefined) return false;
        try {
            const { subscriptions } = await this.#client;
            return subscriptions.deselectResource(uri);
        } catch {
            return false;
        }
    }

    close(): Promise<void> {
        this.#closure ??= this.#close();
        return this.#closure;
    }

    async #close(): Promise<void> {
        this.#closed = true;
        this.#abort.abort(new Error(`MCP server '${this.#alias}' connection is closed.`));
        const client = this.#client;
        this.#client = undefined;
        const openingTransport = this.#openingTransport;
        this.#openingTransport = undefined;
        const pending = this.#pendingAuthorization;
        this.#pendingAuthorization = undefined;
        const closures: Promise<void>[] = [];
        if (openingTransport !== undefined) closures.push(openingTransport.close());
        if (client !== undefined) {
            closures.push(client.then(
                async ({ client: connected, subscriptions }) => {
                    // {§mcp-setup} — active Task cleanup still needs the transport.
                    await Promise.all([...this.#requests, ...this.#passiveRequests, subscriptions.retire()]);
                    await connected.close();
                },
                () => undefined,
            ));
        }
        const wagClients = [...this.#wagSubjectClients.values()];
        this.#wagSubjectClients.clear();
        for (const subjectClient of wagClients) {
            closures.push(subjectClient.then(
                async ({ client: connected, subscriptions }) => {
                    await Promise.all([...this.#requests, ...this.#passiveRequests, subscriptions.retire()]);
                    await connected.close();
                },
                () => undefined,
            ));
        }
        const emaClients = [...this.#emaSubjectClients.values()];
        this.#emaSubjectClients.clear();
        for (const subjectClient of emaClients) {
            closures.push(subjectClient.then(
                async ({ client: connected, subscriptions }) => {
                    await Promise.all([...this.#requests, ...this.#passiveRequests, subscriptions.retire()]);
                    await connected.close();
                },
                () => undefined,
            ));
        }
        const oauthClients = [...this.#oauthSubjectClients.values()];
        this.#oauthSubjectClients.clear();
        for (const entry of oauthClients) {
            closures.push(entry.client.then(
                async ({ client: connected, subscriptions }) => {
                    await Promise.all([...this.#requests, ...this.#passiveRequests, subscriptions.retire()]);
                    await connected.close();
                },
                () => undefined,
            ));
        }
        if (pending?.standaloneTransport === true) closures.push(pending.transport.close());
        const settled = await Promise.allSettled(closures);
        const ownedWatchdog = this.#ownedWatchdog;
        this.#ownedWatchdog = undefined;
        if (ownedWatchdog !== undefined) {
            await ownedWatchdog.close().catch(() => undefined);
        }
        const failures = settled.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : []);
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) {
            throw new AggregateError(failures, `MCP server '${this.#alias}' shutdown failed.`);
        }
    }

    describeError(error: unknown): string {
        return message(error);
    }
}
