// {§mcp-http-server} — Well-known AI Catalog (`/.well-known/ai-catalog.json`) and
// SEP-1649 MCP Server Card (`/mcp[/<workspace>[/<session>]]/server-card`) discovery routes (#1900).

import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import {
    Problems,
    admitBrowserOrigin,
    isRecord,
    parseHttpRequestTarget,
    resolvePublicOrigin,
} from "@plurnk/plurnk-contracts";
import { writeHttpProblem, type ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { McpRouteTarget } from "./EventBus.ts";
import {
    admitRequest,
    applyDiscoveryCorsHeaders,
    evaluateMcpBearerCapabilities,
    insufficientMcpScopeRefusal,
    mcpHttpProblem,
    serviceStoppingProblem,
} from "./HttpExchange.ts";
import { resolveMcpRouteTarget } from "./RouteTarget.ts";
import { resolveMcpServerIdentity } from "./ServerIdentity.ts";
import {
    AI_CATALOG_MEDIA_TYPE,
    AI_CATALOG_WELL_KNOWN_PATH,
    MCP_SERVER_CARD_MEDIA_TYPE,
    PRIVATE_DISCOVERY_CACHE_CONTROL,
    PUBLIC_DISCOVERY_CACHE_CONTROL,
    buildPlurnkAiCatalog,
    buildPlurnkServerCard,
    computeEntityTag,
    matchesIfNoneMatch,
    type ServerCardExtensionsInfo,
} from "../serverCard.ts";

export type ServerCardPathMatch =
    | { readonly matched: false }
    | {
          readonly matched: true;
          readonly ok: true;
          readonly workspaceSegment?: string;
          readonly sessionSegment?: string;
      }
    | { readonly matched: true; readonly ok: false; readonly problem: ReturnType<typeof mcpHttpProblem> };

export interface DiscoveryRouteHost {
    readonly seam: ApplicationPort;
    readonly allowOrigin: string;
    readonly isStopped: () => boolean;
    readonly readPackageVersion: () => string;
    readonly extensionsInfo?: ServerCardExtensionsInfo;
}

let cachedPackageVersion: string | null = null;

export const readMcpPackageVersion = (): string => {
    if (cachedPackageVersion !== null) return cachedPackageVersion;
    const mcpPkg: unknown = createRequire(import.meta.url)("../../package.json");
    const version =
        isRecord(mcpPkg) && typeof mcpPkg.version === "string" && mcpPkg.version.length > 0
            ? mcpPkg.version
            : "4.0.0";
    cachedPackageVersion = version;
    return version;
};

const resolveDiscoveryOrigin = (seam: ApplicationPort, req: IncomingMessage): string => {
    const publicOrigin = resolvePublicOrigin(req, seam.httpAddress(), seam.credentials);
    if (publicOrigin.length > 0) return publicOrigin;
    const hostHeader =
        typeof req.headers.host === "string" && req.headers.host.trim().length > 0
            ? req.headers.host.trim()
            : "127.0.0.1";
    return `http://${hostHeader}`;
};

const writeDiscoveryDocument = (
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    mediaType: string,
    document: unknown,
    cacheControl: string,
    varyAuth = false,
): void => {
    const body = `${JSON.stringify(document, null, 2)}\n`;
    const etag = computeEntityTag(body);
    const headers: Record<string, string | number> = {
        "cache-control": cacheControl,
        etag,
        ...(varyAuth ? { vary: "Authorization" } : {}),
    };
    if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
        res.writeHead(304, headers);
        res.end();
        return;
    }
    headers["content-type"] = `${mediaType}; charset=utf-8`;
    headers["content-length"] = Buffer.byteLength(body);
    res.writeHead(200, headers);
    res.end(method === "HEAD" ? undefined : body);
};

export const matchServerCardPathname = (pathname: string): ServerCardPathMatch => {
    if (!pathname.startsWith("/mcp/")) return { matched: false };
    const trimmed = pathname.endsWith("/") ? pathname.slice("/mcp/".length, -1) : pathname.slice("/mcp/".length);
    if (trimmed.length === 0) return { matched: false };
    const rawParts = trimmed.split("/");
    if (rawParts.at(-1) !== "server-card") return { matched: false };
    if (rawParts.length > 3 || rawParts.some((part) => part.length === 0)) {
        return {
            matched: true,
            ok: false,
            problem: mcpHttpProblem("route-not-found", 404, "The requested MCP route does not exist.", {
                path: pathname,
                stage: "routing",
                retryable: false,
            }),
        };
    }
    try {
        const scopeParts = rawParts.slice(0, -1).map((part) => decodeURIComponent(part));
        return {
            matched: true,
            ok: true,
            ...(scopeParts[0] !== undefined ? { workspaceSegment: scopeParts[0] } : {}),
            ...(scopeParts[1] !== undefined ? { sessionSegment: scopeParts[1] } : {}),
        };
    } catch {
        return {
            matched: true,
            ok: false,
            problem: mcpHttpProblem(
                "request-target-invalid",
                400,
                "The MCP route contains malformed percent-encoding.",
                {
                    path: pathname,
                    stage: "routing",
                    retryable: false,
                },
            ),
        };
    }
};

export const routeAiCatalog = async (
    host: DiscoveryRouteHost,
    req: IncomingMessage,
    res: ServerResponse,
): Promise<void> => {
    applyDiscoveryCorsHeaders(res, host.allowOrigin);
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
    }
    if (host.isStopped()) {
        writeHttpProblem(res, serviceStoppingProblem());
        return;
    }
    const browserOrigin = admitBrowserOrigin(req, {
        allowOrigin: host.allowOrigin,
        listener: host.seam.httpAddress(),
        domain: "mcp:http",
    });
    if (!browserOrigin.ok) {
        writeHttpProblem(res, browserOrigin.problem);
        return;
    }
    const hostHeader =
        typeof req.headers.host === "string" && req.headers.host.trim().length > 0
            ? req.headers.host.trim()
            : "127.0.0.1";
    const targetResult = parseHttpRequestTarget(
        req.url,
        AI_CATALOG_WELL_KNOWN_PATH,
        `http://${hostHeader}`,
        "mcp:http",
    );
    if (!targetResult.ok) {
        writeHttpProblem(res, targetResult.problem);
        return;
    }
    if (targetResult.url.pathname !== AI_CATALOG_WELL_KNOWN_PATH) {
        writeHttpProblem(
            res,
            mcpHttpProblem("route-not-found", 404, "The requested AI Catalog route does not exist.", {
                path: targetResult.url.pathname,
                stage: "routing",
                retryable: false,
            }),
        );
        return;
    }
    if (method !== "GET" && method !== "HEAD") {
        writeHttpProblem(
            res,
            mcpHttpProblem("method-not-allowed", 405, "Method not allowed.", {
                stage: "routing",
                retryable: false,
            }),
            { allow: "GET, HEAD, OPTIONS" },
        );
        return;
    }
    const origin = resolveDiscoveryOrigin(host.seam, req);
    writeDiscoveryDocument(
        req,
        res,
        method,
        AI_CATALOG_MEDIA_TYPE,
        buildPlurnkAiCatalog(origin),
        PUBLIC_DISCOVERY_CACHE_CONTROL,
    );
};

export const routeServerCard = async (
    host: DiscoveryRouteHost,
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    cardMatch: Extract<ServerCardPathMatch, { readonly matched: true }>,
): Promise<void> => {
    applyDiscoveryCorsHeaders(res, host.allowOrigin);
    if (method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
    }
    if (host.isStopped()) {
        writeHttpProblem(res, serviceStoppingProblem());
        return;
    }
    const browserOrigin = admitBrowserOrigin(req, {
        allowOrigin: host.allowOrigin,
        listener: host.seam.httpAddress(),
        domain: "mcp:http",
    });
    if (!browserOrigin.ok) {
        writeHttpProblem(res, browserOrigin.problem);
        return;
    }
    if (!cardMatch.ok) {
        writeHttpProblem(res, cardMatch.problem);
        return;
    }
    if (method !== "GET" && method !== "HEAD") {
        writeHttpProblem(
            res,
            mcpHttpProblem("method-not-allowed", 405, "Method not allowed.", {
                stage: "routing",
                retryable: false,
            }),
            { allow: "GET, HEAD, OPTIONS" },
        );
        return;
    }

    const origin = resolveDiscoveryOrigin(host.seam, req);
    const version = host.readPackageVersion();
    const { workspaceSegment, sessionSegment } = cardMatch;
    const isScoped = workspaceSegment !== undefined || sessionSegment !== undefined;
    const authEnabled = host.seam.credentials.face() !== null;
    const hasAuthHeader =
        typeof req.headers.authorization === "string" && req.headers.authorization.trim().length > 0;
    const hasAssumeScope =
        typeof req.headers["plurnk-assume-scope"] === "string"
        && req.headers["plurnk-assume-scope"].trim().length > 0;

    if (authEnabled && !isScoped && !hasAuthHeader && !hasAssumeScope) {
        const card = buildPlurnkServerCard({
            remoteUrl: `${origin}/mcp`,
            version,
            title: "Plurnk",
            ...(host.extensionsInfo !== undefined ? { extensionsInfo: host.extensionsInfo } : {}),
        });
        writeDiscoveryDocument(
            req,
            res,
            method,
            MCP_SERVER_CARD_MEDIA_TYPE,
            card,
            PUBLIC_DISCOVERY_CACHE_CONTROL,
            true,
        );
        return;
    }

    const admission = await admitRequest(host.seam.credentials, req);
    if (!admission.ok) {
        writeHttpProblem(res, admission.problem, { "www-authenticate": admission.challenge });
        return;
    }
    const capabilities = evaluateMcpBearerCapabilities(host.seam.credentials, admission.scopes);
    const buildInsufficientScope = (requiredScopes: readonly string[], detail?: string) =>
        insufficientMcpScopeRefusal(host.seam.credentials, req, requiredScopes, detail);

    let target: McpRouteTarget;
    try {
        target = await resolveMcpRouteTarget(
            host.seam,
            workspaceSegment,
            sessionSegment,
            {
                capabilities,
                activateWorkspace: false,
                buildInsufficientScope,
            },
        );
    } catch (cause) {
        const problem = Problems.fromError(cause);
        if (problem !== null) {
            const challenge: Readonly<Record<string, string>> | undefined =
                isRecord(cause) && typeof cause.challenge === "string"
                    ? { "www-authenticate": cause.challenge }
                    : undefined;
            writeHttpProblem(res, problem, challenge);
            return;
        }
        throw cause;
    }

    const identity = await resolveMcpServerIdentity(host.seam, target, version);
    const remotePath =
        workspaceSegment === undefined
            ? "/mcp"
            : sessionSegment === undefined
              ? `/mcp/${encodeURIComponent(workspaceSegment)}`
              : `/mcp/${encodeURIComponent(workspaceSegment)}/${encodeURIComponent(sessionSegment)}`;
    const card = buildPlurnkServerCard({
        remoteUrl: `${origin}${remotePath}`,
        version,
        title: identity.serverInfo.title,
        ...(identity.serverInfo.description !== undefined
            ? { description: identity.serverInfo.description }
            : {}),
        ...(host.extensionsInfo !== undefined ? { extensionsInfo: host.extensionsInfo } : {}),
    });
    writeDiscoveryDocument(
        req,
        res,
        method,
        MCP_SERVER_CARD_MEDIA_TYPE,
        card,
        authEnabled ? PRIVATE_DISCOVERY_CACHE_CONTROL : PUBLIC_DISCOVERY_CACHE_CONTROL,
        authEnabled,
    );
};
