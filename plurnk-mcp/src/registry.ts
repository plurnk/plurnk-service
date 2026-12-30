// {§mcp-module} — `discover` searches the official MCP Registry (API v0.1). A listed server's
// stdio packages become self-contained standard entries and its Streamable HTTP remotes become URL
// entries; anything that needs a person's input first (a template variable, a required argument with
// no value) has no entry. Nothing here installs, launches, or connects.
import { Validator, isRecord } from "@plurnk/plurnk-contracts";
import type { McpServerDefinition } from "@plurnk/plurnk-contracts";
import { ResponseTooLargeError, limitResponseBytes, outboundFetch } from "@plurnk/plurnk-meta";

type McpServerEntry = McpServerDefinition;

interface Argument {
    readonly type?: unknown;
    readonly name?: unknown;
    readonly value?: unknown;
    readonly default?: unknown;
    readonly isRequired?: unknown;
}

interface KeyValue {
    readonly name?: unknown;
    readonly value?: unknown;
    readonly default?: unknown;
    readonly isRequired?: unknown;
    readonly isSecret?: unknown;
}

interface Package {
    readonly registryType?: unknown;
    readonly identifier?: unknown;
    readonly version?: unknown;
    readonly runtimeHint?: unknown;
    readonly transport?: {
        readonly type?: unknown;
        readonly url?: unknown;
        readonly headers?: readonly KeyValue[];
        readonly authorization?: unknown;
        readonly authentication?: unknown;
    };
    readonly runtimeArguments?: readonly Argument[];
    readonly packageArguments?: readonly Argument[];
    readonly environmentVariables?: readonly KeyValue[];
}

interface Remote {
    readonly type?: unknown;
    readonly url?: unknown;
    readonly headers?: readonly KeyValue[];
    readonly authorization?: unknown;
    readonly authentication?: unknown;
}

export interface RegistryServer {
    readonly name: string;
    readonly version: string;
    readonly description?: string;
    readonly packages?: readonly Package[];
    readonly remotes?: readonly Remote[];
}

export interface RegistryEntry {
    readonly alias: string;
    readonly summary: string;
    readonly entry: McpServerEntry;
    readonly reference: string;
}

const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;
const templated = (value: string): boolean => /\{[^}]*\}/u.test(value);

const ociReference = (identifier: string, version: string): string => {
    const tail = identifier.slice(identifier.lastIndexOf("/") + 1);
    if (version.length === 0 || tail.includes(":") || identifier.includes("@")) {
        return identifier;
    }
    return `${identifier}:${version}`;
};

// The command each registry type runs through, as the registry's own examples launch it; a
// non-interactive flag keeps a first-run install prompt off the protocol's stdin.
const RUNNERS: Readonly<Record<string, { readonly command: string; readonly flags: readonly string[]; readonly reference: (identifier: string, version: string) => string }>> = {
    npm: { command: "npx", flags: ["-y"], reference: (identifier, version) => `${identifier}@${version}` },
    pypi: { command: "uvx", flags: [], reference: (identifier, version) => `${identifier}@${version}` },
    nuget: { command: "dnx", flags: [], reference: (identifier, version) => `${identifier}@${version}` },
    oci: { command: "docker", flags: ["run", "-i", "--rm"], reference: ociReference },
};

// Positional values in order, named ones as `--name value`; null when one needs a person's input.
const argv = (args: readonly Argument[] | undefined): string[] | null => {
    const out: string[] = [];
    for (const arg of args ?? []) {
        const value = text(arg.value) ?? text(arg.default);
        if (value !== undefined && templated(value)) return null;
        if (value === undefined) {
            if (arg.isRequired === true) return null;
            continue;
        }
        if (arg.type === "named") {
            const name = text(arg.name);
            if (name === undefined) return null;
            out.push(name, value);
        } else {
            out.push(value);
        }
    }
    return out;
};

// The server's registry name's last segment, as plurnk spells a server.
export const aliasOf = (registryName: string): string | null => {
    const alias = (registryName.split("/").at(-1) ?? "")
        .toLowerCase()
        .replaceAll(/[^a-z0-9-]+/gu, "-")
        .replace(/^[^a-z]+/u, "")
        .replace(/-+$/u, "");
    return alias.length === 0 ? null : alias;
};

const packageEntry = (pkg: Package): { entry: McpServerEntry; launch: string; needs: string[] } | null => {
    const registryType = text(pkg.registryType);
    const identifier = text(pkg.identifier);
    const version = text(pkg.version);
    const runner = registryType === undefined ? undefined : RUNNERS[registryType];
    if (runner === undefined || identifier === undefined || (version === undefined && registryType !== "oci")) return null;
    const command = text(pkg.runtimeHint) ?? runner.command;
    const packageRef = runner.reference(identifier, version ?? "");
    const envNeeds = (pkg.environmentVariables ?? [])
        .filter((variable) => variable.isRequired === true && text(variable.default) === undefined)
        .flatMap((variable) => text(variable.name) ?? []);
    if (pkg.transport?.type === "streamable-http" || pkg.transport?.type === "http") {
        const httpTransport = remoteEntry({
            type: "streamable-http",
            url: pkg.transport.url,
            headers: pkg.transport.headers,
            authorization: pkg.transport.authorization,
            authentication: pkg.transport.authentication,
        });
        if (httpTransport === null) return null;
        return {
            entry: httpTransport.entry,
            launch: `${httpTransport.launch} (${command} ${packageRef})`,
            needs: [...envNeeds, ...httpTransport.needs],
        };
    }
    if (pkg.transport?.type !== "stdio") return null;
    const runtime = argv(pkg.runtimeArguments);
    const packaged = argv(pkg.packageArguments);
    if (runtime === null || packaged === null) return null;
    const variables = (pkg.environmentVariables ?? []).flatMap((variable) => text(variable.name) ?? []);
    const flags = runner.flags.filter((flag) => !runtime.includes(flag));
    // A container inherits nothing: each declared variable passes through from the launch environment.
    const passed = registryType === "oci" ? variables.flatMap((name) => ["-e", name]) : [];
    const args = [...flags, ...passed, ...runtime, packageRef, ...packaged];
    return { entry: { type: "stdio", command, args }, launch: [command, ...args].join(" "), needs: envNeeds };
};

type StreamableHttpAuthorization = NonNullable<
    Extract<McpServerEntry, { readonly type: "streamable-http" }>["authorization"]
>;

const remoteAuthorization = (remote: Remote): StreamableHttpAuthorization | undefined => {
    const raw = isRecord(remote.authorization)
        ? remote.authorization
        : isRecord(remote.authentication)
            ? remote.authentication
            : undefined;
    if (raw === undefined) return undefined;
    const rawType = text(raw.type)?.trim().toLowerCase();
    if (rawType === "wag" || rawType === "jwt-bearer") {
        const scope = text(raw.scope)?.trim();
        const issuer = text(raw.issuer)?.trim();
        const audience = text(raw.audience)?.trim();
        if (
            (scope !== undefined && (scope.length === 0 || templated(scope))) ||
            (issuer !== undefined && (issuer.length === 0 || templated(issuer))) ||
            (audience !== undefined && (audience.length === 0 || templated(audience)))
        ) {
            return undefined;
        }
        return {
            type: "wag",
            ...(scope === undefined ? {} : { scope }),
            ...(issuer === undefined ? {} : { issuer }),
            ...(audience === undefined ? {} : { audience }),
        };
    }
    if (rawType === "oauth" || rawType === "oauth2") {
        const candidate: Record<string, unknown> = { type: "oauth" };
        for (const field of ["redirectUrl", "clientMetadataUrl", "clientId", "clientSecret", "scope", "issuer"] as const) {
            const val = text(raw[field])?.trim();
            if (val !== undefined && val.length > 0) {
                if (field !== "clientSecret" && templated(val)) return undefined;
                candidate[field] = val;
            }
        }
        if (isRecord(raw.authorizationParams)) {
            candidate.authorizationParams = raw.authorizationParams;
        }
        try {
            return Validator.assertMcpOAuth(candidate);
        } catch {
            return undefined;
        }
    }
    return undefined;
};

const remoteEntry = (remote: Remote): { entry: McpServerEntry; launch: string; needs: string[] } | null => {
    const url = text(remote.url);
    if ((remote.type !== "streamable-http" && remote.type !== "http") || url === undefined || templated(url)) return null;
    const authorization = remoteAuthorization(remote);
    const headers: Record<string, string> = {};
    const needs: string[] = [];
    for (const header of remote.headers ?? []) {
        const name = text(header.name);
        if (name === undefined) return null;
        if (authorization !== undefined && name.toLowerCase() === "authorization") continue;
        const value = header.isSecret === true ? undefined : text(header.value) ?? text(header.default);
        if (value !== undefined && templated(value)) return null;
        if (value !== undefined) headers[name] = value;
        else if (header.isRequired === true) needs.push(`the ${name} header`);
    }
    return {
        entry: {
            type: "streamable-http",
            url,
            ...(Object.keys(headers).length === 0 ? {} : { headers }),
            ...(authorization === undefined ? {} : { authorization }),
        },
        launch: url,
        needs,
    };
};

export const registryEntries = (server: RegistryServer): RegistryEntry[] => {
    const alias = aliasOf(server.name);
    if (alias === null) return [];
    const purpose = server.description?.trim() ?? "";
    return [...(server.packages ?? []).map(packageEntry), ...(server.remotes ?? []).map(remoteEntry)]
        .flatMap((found) => found === null ? [] : [{
            alias,
            summary: [purpose, found.launch, found.needs.length === 0 ? "" : `Needs ${found.needs.join(", ")}.`]
                .filter((part) => part.length > 0).join(" — "),
            entry: found.entry,
            reference: `${server.name}@${server.version}`,
        }]);
};

export class RegistryError extends Error {
    readonly status: number | null;

    constructor(message: string, status: number | null, options?: ErrorOptions) {
        super(message, options);
        this.name = "RegistryError";
        this.status = status;
    }
}

const isServer = (value: unknown): value is RegistryServer => {
    if (!isRecord(value)) return false;
    const server = value;
    return typeof server.name === "string" && typeof server.version === "string";
};

export interface RegistrySearchPage {
    readonly servers: readonly RegistryServer[];
    readonly nextCursor?: string;
}

export interface RegistryAuthContext {
    readonly endpoint: URL;
    readonly unauthorizedResponse?: Response;
    readonly fetchFn: typeof outboundFetch;
}

// One page of the latest version of every server (filtered by `query` when supplied), preserving upstream `metadata.nextCursor`.
export const searchRegistry = async (
    {
        url,
        query,
        cursor,
        limit,
        timeoutMs,
        maxBytes = -1,
        fetchFn = outboundFetch,
        resolveAuthorization,
    }: {
        readonly url: string;
        readonly query?: string;
        readonly cursor?: string;
        readonly limit: number;
        readonly timeoutMs: number;
        readonly maxBytes?: number;
        readonly fetchFn?: typeof outboundFetch;
        readonly resolveAuthorization?: (ctx: RegistryAuthContext) => Promise<string | undefined>;
    },
): Promise<RegistrySearchPage> => {
    const endpoint = new URL("v0.1/servers", url.endsWith("/") ? url : `${url}/`);
    if (query !== undefined && query.trim().length > 0) {
        endpoint.searchParams.set("search", query.trim());
    }
    endpoint.searchParams.set("version", "latest");
    endpoint.searchParams.set("limit", String(limit));
    if (cursor !== undefined && cursor.length > 0) {
        endpoint.searchParams.set("cursor", cursor);
    }
    const timedFetch: typeof outboundFetch = (input, init) =>
        fetchFn(input, { signal: AbortSignal.timeout(timeoutMs), ...init });

    let authHeader: string | undefined;
    if (resolveAuthorization !== undefined) {
        try {
            authHeader = await resolveAuthorization({ endpoint, fetchFn: timedFetch });
        } catch (cause) {
            throw new RegistryError(
                cause instanceof Error && cause.message.length > 0
                    ? cause.message
                    : `Authentication failed for MCP Registry at ${endpoint.origin}.`,
                401,
                { cause },
            );
        }
    }

    const performFetch = async (authorization: string | undefined): Promise<Response> => {
        try {
            return await timedFetch(endpoint, {
                headers: {
                    accept: "application/json",
                    ...(authorization === undefined || authorization.length === 0
                        ? {}
                        : { authorization }),
                },
            });
        } catch (cause) {
            throw new RegistryError(`The MCP Registry at ${endpoint.origin} could not be reached.`, null, { cause });
        }
    };

    let response = await performFetch(authHeader);
    if (response.status === 401 && resolveAuthorization !== undefined) {
        let retryAuth: string | undefined;
        try {
            retryAuth = await resolveAuthorization({
                endpoint,
                unauthorizedResponse: response,
                fetchFn: timedFetch,
            });
        } catch (cause) {
            await response.body?.cancel().catch(() => undefined);
            throw new RegistryError(
                cause instanceof Error && cause.message.length > 0
                    ? cause.message
                    : `Authentication failed for MCP Registry at ${endpoint.origin}.`,
                401,
                { cause },
            );
        }
        if (retryAuth !== undefined && retryAuth.length > 0 && retryAuth !== authHeader) {
            await response.body?.cancel().catch(() => undefined);
            response = await performFetch(retryAuth);
        }
    }
    try {
        response = limitResponseBytes(response, maxBytes, endpoint.href);
    } catch (cause) {
        if (cause instanceof ResponseTooLargeError) {
            throw new RegistryError(`The MCP Registry at ${endpoint.origin} response exceeded the maximum size limit.`, 413, { cause });
        }
        throw cause;
    }
    if (!response.ok) throw new RegistryError(`The MCP Registry at ${endpoint.origin} answered ${response.status}.`, response.status);
    let body: unknown;
    try {
        body = await response.json();
    } catch (cause) {
        if (cause instanceof ResponseTooLargeError) {
            throw new RegistryError(`The MCP Registry at ${endpoint.origin} response exceeded the maximum size limit.`, 413, { cause });
        }
        throw new RegistryError(`The MCP Registry at ${endpoint.origin} answered with malformed JSON.`, response.status, { cause });
    }
    const listed = isRecord(body) ? body.servers : undefined;
    if (!Array.isArray(listed)) throw new RegistryError(`The MCP Registry at ${endpoint.origin} answered without a server list.`, response.status);
    const servers = listed.flatMap((item) => {
        const server = isRecord(item) ? item.server : undefined;
        return isServer(server) ? [server] : [];
    });
    const rawNextCursor = isRecord(body) && isRecord(body.metadata) && typeof body.metadata.nextCursor === "string"
        ? body.metadata.nextCursor.trim()
        : "";
    return {
        servers,
        ...(rawNextCursor.length > 0 ? { nextCursor: rawNextCursor } : {}),
    };
};
