// {§mcp-http-server} — HTTP admission, CORS, Web Standard Request/Response bridging, and TCP backpressure.

import type { AsyncLocalStorage } from "node:async_hooks";
import { addAbortListener, once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
    Problems,
    admitBearerRequest,
    buildCorsHeaders,
    createInsufficientScopeRefusal,
    evaluatePrincipalCapabilities,
    extractW3cTraceContext,
    hasAnySessionAccess,
    isRecord,
    parseScopedRoute,
    type BearerAdmission,
    type CredentialAuthority,
    type InsufficientScopeRefusal,
    type PrincipalCapabilities,
    type ProblemDetails,
    type ScopedRouteParseResult,
    type SessionCapabilityScope,
} from "@plurnk/plurnk-contracts";
import { readIncomingMessageBody as readRequestBody, scheduleBearerExpiry } from "@plurnk/plurnk-contracts/port";
import type { McpRequestContext, McpRouteTarget } from "./EventBus.ts";

export const isInitializePayload = (parsedBody: unknown): boolean =>
    isRecord(parsedBody) && parsedBody.jsonrpc === "2.0" && parsedBody.method === "initialize";

const BASE_CORS_ALLOW_HEADERS =
    "authorization, plurnk-assume-scope, content-type, accept, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, last-event-id, traceparent, tracestate";

const HEADER_TOKEN_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

export const applyCorsHeaders = (res: ServerResponse, origin: string, req?: IncomingMessage): void => {
    if (origin.length === 0) return;
    const requested = req?.headers["access-control-request-headers"];
    const requestedRaw = Array.isArray(requested) ? requested.join(",") : requested;
    const extraParamHeaders: string[] = [];
    if (typeof requestedRaw === "string" && requestedRaw.length > 0) {
        for (const item of requestedRaw.split(",")) {
            const token = item.trim().toLowerCase();
            if (token.startsWith("mcp-param-") && HEADER_TOKEN_PATTERN.test(token)) {
                extraParamHeaders.push(token);
            }
        }
    }
    const allowHeaders =
        extraParamHeaders.length > 0
            ? `${BASE_CORS_ALLOW_HEADERS}, ${[...new Set(extraParamHeaders)].join(", ")}`
            : BASE_CORS_ALLOW_HEADERS;
    const headers = buildCorsHeaders(origin, {
        methods: "GET, POST, DELETE, OPTIONS",
        allowHeaders,
        exposeHeaders: "Mcp-Session-Id",
    });
    for (const [key, value] of Object.entries(headers)) {
        res.setHeader(key, value);
    }
};

export const applyDiscoveryCorsHeaders = (res: ServerResponse, origin: string): void => {
    if (origin.length === 0) return;
    const headers = buildCorsHeaders(origin, {
        methods: "GET, HEAD, OPTIONS",
        allowHeaders: "authorization, plurnk-assume-scope, content-type, accept, if-none-match",
        exposeHeaders: "ETag",
    });
    for (const [key, value] of Object.entries(headers)) {
        res.setHeader(key, value);
    }
};

export const mcpHttpProblem = (
    slug: string,
    status: number,
    detail: string,
    fields: Readonly<Record<string, unknown>> = {},
): ProblemDetails =>
    Problems.create("mcp:http", slug, status, detail, { code: `mcp/http/${slug}`, ...fields });

export const serviceStoppingProblem = (): ProblemDetails =>
    mcpHttpProblem("service-stopping", 503, "The PLURNK service is shutting down.", {
        stage: "shutdown",
        retryable: true,
    });

export const writeJsonRpcHttpError = (
    res: ServerResponse,
    status: number,
    code: number,
    message: string,
    extraHeaders: Readonly<Record<string, string>> = {},
): void => {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    const body = JSON.stringify({
        jsonrpc: "2.0",
        error: { code, message },
        id: null,
    });
    res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        ...extraHeaders,
    });
    res.end(body);
};

export const evaluateMcpBearerCapabilities = (
    credentials: CredentialAuthority,
    scopes: readonly string[] | undefined,
): PrincipalCapabilities | null => {
    const face = credentials.face();
    if (face === null && scopes === undefined) return null;
    const evaluated = evaluatePrincipalCapabilities(scopes, {
        scopesSupported: face?.scopesSupported,
    });
    return evaluated.ok ? evaluated.capabilities : null;
};

const hasAnyMcpSurfaceAccess = (capabilities: PrincipalCapabilities): boolean =>
    hasAnySessionAccess(capabilities) ||
    capabilities.filesAll !== "none" ||
    capabilities.filesByWorkspace.size > 0 ||
    capabilities.filesByWorkspaceName.size > 0 ||
    capabilities.entriesAll !== "none" ||
    capabilities.entriesByWorkspace.size > 0 ||
    capabilities.entriesByWorkspaceName.size > 0;

export const insufficientMcpScopeRefusal = (
    credentials: CredentialAuthority,
    req: IncomingMessage,
    requiredScopes: readonly string[],
    detail?: string,
): InsufficientScopeRefusal =>
    createInsufficientScopeRefusal({
        domain: "mcp:http",
        codePrefix: "mcp/http",
        resourceOrigin: credentials.face()?.issuer(req),
        requiredScopes,
        ...(detail === undefined ? {} : { detail }),
    });

export const admitRequest = async (
    credentials: CredentialAuthority,
    req: IncomingMessage,
): Promise<BearerAdmission> => {
    const admission = await admitBearerRequest(credentials, req, {
        domain: "mcp:http",
        codePrefix: "mcp/http",
    });
    if (!admission.ok) {
        return admission;
    }
    const capabilities = evaluateMcpBearerCapabilities(credentials, admission.scopes);
    if (capabilities !== null && !hasAnyMcpSurfaceAccess(capabilities)) {
        return insufficientMcpScopeRefusal(credentials, req, ["acp", "session", "files:read", "entries:read"]);
    }
    return admission;
};

export const parseRouteSegments = (pathname: string): ScopedRouteParseResult =>
    parseScopedRoute(pathname, {
        mount: "/mcp",
        domain: "mcp:http",
        codePrefix: "mcp/http",
        notFoundDetail: "The requested MCP route does not exist.",
        malformedEncodingDetail: "The MCP route contains malformed percent-encoding.",
    });

export { readRequestBody };

export const BEARER_TOKEN_EXPIRED_REASON = "bearer_token_expired";

export interface ActiveHttpExchange {
    readonly controller: AbortController;
    readonly res: ServerResponse;
}

const writeWebResponse = async (
    req: IncomingMessage,
    res: ServerResponse,
    response: Response,
    signal: AbortSignal,
    expiresAt?: number,
    onBearerExpired?: () => void,
): Promise<void> => {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    const headerObj: Record<string, string> = {};
    response.headers.forEach((value, key) => {
        headerObj[key] = value;
    });
    const isEventStream = (headerObj["content-type"] ?? "").toLowerCase().includes("text/event-stream");
    if (isEventStream) {
        req.socket.setTimeout(0);
        headerObj["x-accel-buffering"] = "no";
    }
    res.writeHead(response.status, headerObj);
    if (isEventStream) {
        res.flushHeaders();
    }
    if (response.body === null) {
        res.end();
        return;
    }
    const stopExpiry = isEventStream
        ? scheduleBearerExpiry(expiresAt, () => {
              onBearerExpired?.();
              if (!res.writableEnded && !res.destroyed) {
                  res.end();
              }
          })
        : () => {};
    const reader = response.body.getReader();
    const abortSub = addAbortListener(signal, () => {
        void reader.cancel().catch(() => undefined);
    });
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (res.writableEnded || res.destroyed) {
                await reader.cancel().catch(() => undefined);
                break;
            }
            if (!res.write(Buffer.from(value))) {
                await once(res, "drain", { signal });
            }
        }
    } finally {
        stopExpiry();
        abortSub[Symbol.dispose]();
        if (!res.writableEnded && !res.destroyed) {
            res.end();
        }
    }
};

export const serveHttpExchange = async (args: {
    readonly activeExchanges: Set<ActiveHttpExchange>;
    readonly requestContext: AsyncLocalStorage<McpRequestContext>;
    readonly req: IncomingMessage;
    readonly res: ServerResponse;
    readonly url: URL;
    readonly method: string;
    readonly bodyBuffer: Buffer | null;
    readonly target: McpRouteTarget;
    readonly subject: string | null;
    readonly handle?: string;
    readonly name?: string;
    readonly canDelegateActor?: boolean;
    readonly identityAssertion?: string;
    readonly expiresAt?: number;
    readonly capabilityScope?: SessionCapabilityScope;
    readonly dispatch: (webRequest: Request) => Promise<Response>;
}): Promise<void> => {
    const {
        activeExchanges,
        requestContext,
        req,
        res,
        url,
        method,
        bodyBuffer,
        target,
        subject,
        handle,
        name,
        canDelegateActor,
        identityAssertion,
        expiresAt,
        capabilityScope,
        dispatch,
    } = args;
    const controller = new AbortController();
    const exchange: ActiveHttpExchange = { controller, res };
    activeExchanges.add(exchange);
    const socket = req.socket;
    const onAbort = (): void => {
        if (!controller.signal.aborted) {
            controller.abort(new Error("HTTP client disconnected"));
        }
    };
    const onResponseClose = (): void => {
        activeExchanges.delete(exchange);
        if (!res.writableEnded) onAbort();
    };
    req.once("aborted", onAbort);
    res.once("close", onResponseClose);
    socket.once("end", onAbort);
    socket.once("close", onAbort);
    socket.once("error", onAbort);
    if (socket.destroyed || socket.readableEnded) {
        onAbort();
    }

    try {
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
            if (typeof value === "string") {
                headers.set(key, value);
            } else if (Array.isArray(value)) {
                for (const item of value) headers.append(key, item);
            }
        }
        const webRequest = new Request(url.href, {
            method,
            headers,
            signal: controller.signal,
            ...(bodyBuffer !== null && bodyBuffer.byteLength > 0 ? { body: new Uint8Array(bodyBuffer) } : {}),
        });

        const traceContext = extractW3cTraceContext(req.headers);
        const response = await requestContext.run(
            {
                target,
                subject,
                ...(handle !== undefined ? { handle } : {}),
                ...(name !== undefined ? { name } : {}),
                ...(canDelegateActor === true ? { canDelegateActor: true } : {}),
                ...(identityAssertion !== undefined ? { identityAssertion } : {}),
                ...(expiresAt !== undefined ? { expiresAt } : {}),
                ...(capabilityScope !== undefined ? { capabilityScope } : {}),
                ...(traceContext !== undefined ? { traceContext } : {}),
            },
            () => dispatch(webRequest),
        );
        await writeWebResponse(req, res, response, controller.signal, expiresAt, () => {
            if (!controller.signal.aborted) {
                controller.abort(BEARER_TOKEN_EXPIRED_REASON);
            }
        });
    } finally {
        req.off("aborted", onAbort);
        res.off("close", onResponseClose);
        socket.off("end", onAbort);
        socket.off("close", onAbort);
        socket.off("error", onAbort);
        activeExchanges.delete(exchange);
    }
};
