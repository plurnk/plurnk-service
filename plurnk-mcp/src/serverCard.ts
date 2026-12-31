// {§mcp-server-card} {§mcp-http-server} {§mcp-module} — SEP-2127 MCP Server Cards (`application/mcp-server-card+json`)
// and AI Catalog (`/.well-known/ai-catalog.json`, `application/ai-catalog+json`) schema validation, inbound rendering,
// conditional ETag caching, outbound domain/URL discovery, and same-origin HTTPS `extensionsInfo` enforcement (#1785).

import { createHash } from "node:crypto";
import {
    Validator,
    isLoopbackHost,
    isRecord,
    type FunctionalityCandidate,
    type JsonSchema,
    type McpServerDefinition,
} from "@plurnk/plurnk-contracts";
import {
    ConfigurationError,
    GuardBlockedError,
    ResponseTooLargeError,
    isPublicUrl,
    limitResponseBytes,
    matchesHostPatterns,
    outboundFetch,
} from "@plurnk/plurnk-meta";
import { actionError, isDeterministicMcpFailure } from "./attachment.ts";
import {
    connectTimeoutMs,
    httpsOnly,
    maxResponseBytes,
    mcpHosts,
    publicOnly,
    workspaceTransports,
} from "./config.ts";
import { readDefinition } from "./definition.ts";
import { aliasOf } from "./registry.ts";

export const MCP_SERVER_CARD_SCHEMA_URI = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";
export const MCP_SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json";
export const AI_CATALOG_MEDIA_TYPE = "application/ai-catalog+json";
export const AI_CATALOG_WELL_KNOWN_PATH = "/.well-known/ai-catalog.json";
export const PLURNK_SERVER_CARD_NAME = "xyz.plurnk/plurnk";
const PLURNK_DEFAULT_CARD_DESCRIPTION = "Agentic operating environment over Streamable HTTP MCP.";
export const PUBLIC_DISCOVERY_CACHE_CONTROL = "public, max-age=3600";
export const PRIVATE_DISCOVERY_CACHE_CONTROL = "private, no-cache";
export const SUPPORTED_MCP_HTTP_PROTOCOL_VERSIONS: readonly string[] = Object.freeze([
    "2026-07-28",
    "2025-11-25",
    "2025-06-18",
]);

const PLURNK_REPOSITORY = Object.freeze({
    source: "github",
    url: "https://github.com/plurnk/plurnk-service",
    subfolder: "plurnk-mcp",
});

export type ServerCardExtensionsInfo = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

interface ServerCardInput {
    readonly choices?: readonly string[];
    readonly default?: string;
    readonly description?: string;
    readonly format?: "boolean" | "filepath" | "number" | "string";
    readonly isRequired?: boolean;
    readonly isSecret?: boolean;
    readonly placeholder?: string;
    readonly value?: string;
}

interface ServerCardHeaderInput extends ServerCardInput {
    readonly name: string;
    readonly variables?: Readonly<Record<string, ServerCardInput>>;
}

interface ServerCardRemote {
    readonly type: "sse" | "streamable-http";
    readonly url: string;
    readonly supportedProtocolVersions?: readonly string[];
    readonly headers?: readonly ServerCardHeaderInput[];
    readonly variables?: Readonly<Record<string, ServerCardInput>>;
    readonly extensionsInfo?: ServerCardExtensionsInfo;
}

export interface McpServerCard {
    readonly $schema: typeof MCP_SERVER_CARD_SCHEMA_URI;
    readonly name: string;
    readonly version: string;
    readonly description: string;
    readonly title?: string;
    readonly websiteUrl?: string;
    readonly repository?: {
        readonly source: string;
        readonly url: string;
        readonly subfolder?: string;
        readonly id?: string;
    };
    readonly icons?: ReadonlyArray<{
        readonly src: string;
        readonly mimeType?: string;
        readonly sizes?: readonly string[];
        readonly theme?: "dark" | "light";
    }>;
    readonly remotes?: readonly ServerCardRemote[];
    readonly _meta?: Readonly<Record<string, unknown>>;
}

interface AiCatalogEntry {
    readonly identifier: string;
    readonly type: string;
    readonly url?: string;
    readonly data?: unknown;
}

export interface AiCatalogDocument {
    readonly specVersion: string;
    readonly entries: readonly AiCatalogEntry[];
}

export type ServerCardSource =
    | {
          readonly kind: "fetched";
          readonly cardUrl: string;
          readonly redirectedCrossOrigin?: boolean;
      }
    | {
          readonly kind: "inline";
          readonly catalogUrl: string;
      };

// Exact JSON Schema 2020-12 from `modelcontextprotocol/ext-server-card` (`schema.json` @ `28db12c9b4`).
const SERVER_CARD_FIELD_BOUNDS = Object.freeze({
    text: { minLength: 1, maxLength: 100 },
    name: { minLength: 3, maxLength: 200 },
    version: { maxLength: 255 },
});

const MCP_SERVER_CARD_JSON_SCHEMA: JsonSchema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $ref: "#/$defs/ServerCard",
    $defs: {
        Icon: {
            type: "object",
            required: ["src"],
            properties: {
                mimeType: { type: "string" },
                sizes: { type: "array", items: { type: "string" } },
                src: { type: "string", format: "uri" },
                theme: { type: "string", enum: ["dark", "light"] },
            },
        },
        Input: {
            type: "object",
            properties: {
                choices: { type: "array", items: { type: "string" } },
                default: { type: "string" },
                description: { type: "string" },
                format: { type: "string", enum: ["boolean", "filepath", "number", "string"] },
                isRequired: { type: "boolean" },
                isSecret: { type: "boolean" },
                placeholder: { type: "string" },
                value: { type: "string" },
            },
        },
        JSONObject: {
            type: "object",
            additionalProperties: { $ref: "#/$defs/JSONValue" },
        },
        JSONValue: {
            anyOf: [
                { $ref: "#/$defs/JSONObject" },
                { type: "array", items: { $ref: "#/$defs/JSONValue" } },
                { type: ["string", "integer", "boolean"] },
            ],
        },
        KeyValueInput: {
            type: "object",
            required: ["name"],
            properties: {
                choices: { type: "array", items: { type: "string" } },
                default: { type: "string" },
                description: { type: "string" },
                format: { type: "string", enum: ["boolean", "filepath", "number", "string"] },
                isRequired: { type: "boolean" },
                isSecret: { type: "boolean" },
                name: { type: "string" },
                placeholder: { type: "string" },
                value: { type: "string" },
                variables: { type: "object", additionalProperties: { $ref: "#/$defs/Input" } },
            },
        },
        MetaObject: {
            type: "object",
            additionalProperties: {},
        },
        Remote: {
            type: "object",
            required: ["type", "url"],
            properties: {
                extensionsInfo: {
                    type: "object",
                    additionalProperties: { $ref: "#/$defs/JSONObject" },
                },
                headers: {
                    type: "array",
                    items: { $ref: "#/$defs/KeyValueInput" },
                },
                supportedProtocolVersions: {
                    type: "array",
                    items: { type: "string" },
                },
                type: {
                    type: "string",
                    enum: ["sse", "streamable-http"],
                },
                url: {
                    type: "string",
                    pattern: "^(https?://[^\\s]+|\\{[a-zA-Z_][a-zA-Z0-9_]*\\}[^\\s]*)$",
                },
                variables: {
                    type: "object",
                    additionalProperties: { $ref: "#/$defs/Input" },
                },
            },
        },
        Repository: {
            type: "object",
            required: ["source", "url"],
            properties: {
                id: { type: "string" },
                source: { type: "string" },
                subfolder: { type: "string" },
                url: { type: "string", format: "uri" },
            },
        },
        ServerCard: {
            type: "object",
            required: ["$schema", "description", "name", "version"],
            properties: {
                $schema: {
                    type: "string",
                    format: "uri",
                    pattern: "^https://static\\.modelcontextprotocol\\.io/schemas/v1/server-card\\.schema\\.json$",
                },
                _meta: { $ref: "#/$defs/MetaObject" },
                description: {
                    type: "string",
                    ...SERVER_CARD_FIELD_BOUNDS.text,
                },
                icons: {
                    type: "array",
                    items: { $ref: "#/$defs/Icon" },
                },
                name: {
                    type: "string",
                    ...SERVER_CARD_FIELD_BOUNDS.name,
                    pattern: "^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$",
                },
                remotes: {
                    type: "array",
                    items: { $ref: "#/$defs/Remote" },
                },
                repository: { $ref: "#/$defs/Repository" },
                title: {
                    type: "string",
                    ...SERVER_CARD_FIELD_BOUNDS.text,
                },
                version: {
                    type: "string",
                    ...SERVER_CARD_FIELD_BOUNDS.version,
                },
                websiteUrl: {
                    type: "string",
                    format: "uri",
                },
            },
        },
    },
};

const META_LABEL_RE = /^[A-Za-z](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u;
const META_NAME_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)?$/u;
const VERSION_RANGE_RE = /(?:^\s*(?:\^|~|>=|<=|>|<|=)|(?:^|[.-])(?:\*|x|X)(?:$|[.-])|\s+\|\|\s+)/u;

export const isValidMetaKey = (key: string, requirePrefix: boolean): boolean => {
    const slash = key.indexOf("/");
    if (slash < 0) {
        if (requirePrefix) return false;
        return key.length === 0 || META_NAME_RE.test(key);
    }
    if (key.indexOf("/", slash + 1) >= 0) return false;
    const prefix = key.slice(0, slash);
    const name = key.slice(slash + 1);
    if (prefix.length === 0) return false;
    const labels = prefix.split(".");
    if (!labels.every((label) => META_LABEL_RE.test(label))) return false;
    if (requirePrefix && name.length === 0) return false;
    return META_NAME_RE.test(name);
};

export const validateMcpServerCard = (
    input: unknown,
): { readonly ok: true; readonly card: McpServerCard } | { readonly ok: false; readonly error: string } => {
    const schemaCheck = Validator.validateJsonSchemaInstance(MCP_SERVER_CARD_JSON_SCHEMA, input);
    if (!schemaCheck.valid || !isRecord(input)) {
        const msg =
            schemaCheck.errors.map((e) => `${e.instanceLocation || "/"}: ${e.error}`).join("; ")
            || "Invalid MCP Server Card document.";
        return { ok: false, error: msg };
    }
    if (typeof input.version !== "string" || input.version.trim().length === 0 || VERSION_RANGE_RE.test(input.version)) {
        return { ok: false, error: "/version: Version must be a concrete version string, not a version range." };
    }
    if (input.websiteUrl !== undefined && (typeof input.websiteUrl !== "string" || !URL.canParse(input.websiteUrl))) {
        return { ok: false, error: "/websiteUrl: Must be a valid URI." };
    }
    if (isRecord(input.repository) && (typeof input.repository.url !== "string" || !URL.canParse(input.repository.url))) {
        return { ok: false, error: "/repository/url: Must be a valid URI." };
    }
    if (Array.isArray(input.icons)) {
        for (const [idx, icon] of input.icons.entries()) {
            if (!isRecord(icon) || typeof icon.src !== "string" || !URL.canParse(icon.src)) {
                return { ok: false, error: `/icons/${idx}/src: Must be a valid URI.` };
            }
        }
    }
    if (isRecord(input._meta)) {
        for (const key of Object.keys(input._meta)) {
            if (!isValidMetaKey(key, false)) {
                return { ok: false, error: `/_meta/${key}: Invalid MCP _meta key.` };
            }
        }
    }
    if (Array.isArray(input.remotes)) {
        for (const [idx, remote] of input.remotes.entries()) {
            if (isRecord(remote) && isRecord(remote.extensionsInfo)) {
                for (const key of Object.keys(remote.extensionsInfo)) {
                    if (!isValidMetaKey(key, true)) {
                        return {
                            ok: false,
                            error: `/remotes/${idx}/extensionsInfo/${key}: Extension key must carry a valid reverse-DNS prefix.`,
                        };
                    }
                }
            }
        }
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated against MCP_SERVER_CARD_JSON_SCHEMA and additional format/key rules
    return { ok: true, card: input as unknown as McpServerCard };
};

export const validateAiCatalog = (
    input: unknown,
): { readonly ok: true; readonly catalog: AiCatalogDocument } | { readonly ok: false; readonly error: string } => {
    if (!isRecord(input)) {
        return { ok: false, error: "AI Catalog must be a JSON object." };
    }
    if (typeof input.specVersion !== "string" || input.specVersion.trim().length === 0) {
        return { ok: false, error: "AI Catalog requires a non-empty 'specVersion' string." };
    }
    if (!Array.isArray(input.entries)) {
        return { ok: false, error: "AI Catalog requires an 'entries' array." };
    }
    const entries: AiCatalogEntry[] = [];
    for (const [idx, raw] of input.entries.entries()) {
        if (!isRecord(raw) || typeof raw.identifier !== "string" || raw.identifier.trim().length === 0 || typeof raw.type !== "string" || raw.type.trim().length === 0) {
            return { ok: false, error: `AI Catalog entry ${idx} requires non-empty 'identifier' and 'type' strings.` };
        }
        if (raw.type === MCP_SERVER_CARD_MEDIA_TYPE) {
            const hasUrl = typeof raw.url === "string" && raw.url.trim().length > 0;
            const hasData = raw.data !== undefined;
            if (hasUrl === hasData) {
                return {
                    ok: false,
                    error: `AI Catalog Server Card entry '${raw.identifier}' must specify exactly one of 'url' or 'data'.`,
                };
            }
        }
        entries.push({
            identifier: raw.identifier.trim(),
            type: raw.type.trim(),
            ...(typeof raw.url === "string" ? { url: raw.url.trim() } : {}),
            ...(raw.data !== undefined ? { data: raw.data } : {}),
        });
    }
    return {
        ok: true,
        catalog: {
            specVersion: input.specVersion.trim(),
            entries,
        },
    };
};

const normalizeBoundedCardText = (raw: string | undefined, fallback?: string): string | undefined => {
    const collapsed = (raw ?? "").replace(/\s+/gu, " ").trim();
    const text = collapsed.length > 0 ? collapsed : (fallback ?? "");
    if (text.length === 0) return undefined;
    const bound = SERVER_CARD_FIELD_BOUNDS.text.maxLength;
    if (text.length <= bound) return text;
    let sliced = text.slice(0, bound - 1);
    const tailCode = sliced.charCodeAt(sliced.length - 1);
    if (tailCode >= 0xd800 && tailCode <= 0xdbff) {
        sliced = sliced.slice(0, -1);
    }
    return `${sliced.trimEnd()}…`;
};

export const buildPlurnkServerCard = (args: {
    readonly remoteUrl: string;
    readonly version: string;
    readonly title?: string;
    readonly description?: string;
    readonly extensionsInfo?: ServerCardExtensionsInfo;
}): McpServerCard => {
    const title = normalizeBoundedCardText(args.title);
    const description =
        normalizeBoundedCardText(args.description, PLURNK_DEFAULT_CARD_DESCRIPTION)
        ?? PLURNK_DEFAULT_CARD_DESCRIPTION;
    const version = args.version.trim().slice(0, SERVER_CARD_FIELD_BOUNDS.version.maxLength) || "0.0.0";
    const validExtensionsInfo =
        args.extensionsInfo !== undefined && Object.keys(args.extensionsInfo).length > 0
            ? args.extensionsInfo
            : undefined;
    return {
        $schema: MCP_SERVER_CARD_SCHEMA_URI,
        name: PLURNK_SERVER_CARD_NAME,
        version,
        ...(title !== undefined ? { title } : {}),
        description,
        repository: PLURNK_REPOSITORY,
        remotes: [
            {
                type: "streamable-http",
                url: args.remoteUrl,
                supportedProtocolVersions: [...SUPPORTED_MCP_HTTP_PROTOCOL_VERSIONS],
                ...(validExtensionsInfo !== undefined ? { extensionsInfo: validExtensionsInfo } : {}),
            },
        ],
    };
};

export const buildPlurnkAiCatalog = (origin: string): AiCatalogDocument => {
    let publisher = "plurnk.xyz";
    try {
        const host = new URL(origin).hostname.replace(/^\[|\]$/gu, "").toLowerCase();
        if (host.length > 0) {
            publisher = host.replaceAll(":", "-");
        }
    } catch {
        publisher = "plurnk.xyz";
    }
    const base = origin.endsWith("/") ? origin.slice(0, -1) : origin;
    return {
        specVersion: "1.0",
        entries: [
            {
                identifier: `urn:air:${publisher}:mcp:plurnk`,
                type: MCP_SERVER_CARD_MEDIA_TYPE,
                url: `${base}/mcp/server-card`,
            },
        ],
    };
};

export const computeEntityTag = (body: string): string => {
    const hex = createHash("sha256").update(body, "utf8").digest("hex").slice(0, 32);
    return `"${hex}"`;
};

const stripWeakPrefix = (tag: string): string =>
    tag.startsWith("W/") || tag.startsWith("w/") ? tag.slice(2).trim() : tag.trim();

export const matchesIfNoneMatch = (
    ifNoneMatchHeader: string | readonly string[] | undefined,
    etag: string,
): boolean => {
    const raw =
        typeof ifNoneMatchHeader === "string"
            ? ifNoneMatchHeader
            : Array.isArray(ifNoneMatchHeader)
              ? ifNoneMatchHeader.join(",")
              : "";
    const trimmed = raw.trim();
    if (trimmed.length === 0) return false;
    if (trimmed === "*") return true;
    const normalizedTarget = stripWeakPrefix(etag);
    for (const part of trimmed.split(",")) {
        if (stripWeakPrefix(part) === normalizedTarget) {
            return true;
        }
    }
    return false;
};

// {§mcp-server-card} SEP-2127 normative security rule: security-relevant `extensionsInfo` (e.g. webhook
// signingKeys or egressIpRanges) is retained ONLY when the Server Card was fetched directly over HTTPS
// from the exact same origin as the remote's resolved URL, with no cross-origin redirect and never from
// inline AI Catalog `data`.
export const resolveTrustedRemoteExtensionsInfo = (
    resolvedRemoteUrl: string,
    extensionsInfo: ServerCardExtensionsInfo | undefined,
    source: ServerCardSource,
): ServerCardExtensionsInfo | undefined => {
    if (extensionsInfo === undefined || Object.keys(extensionsInfo).length === 0) {
        return undefined;
    }
    if (source.kind !== "fetched" || source.redirectedCrossOrigin === true) {
        return undefined;
    }
    try {
        const cardOrigin = new URL(source.cardUrl);
        const remoteOrigin = new URL(resolvedRemoteUrl);
        if (
            cardOrigin.protocol === "https:"
            && remoteOrigin.protocol === "https:"
            && cardOrigin.origin === remoteOrigin.origin
        ) {
            return extensionsInfo;
        }
    } catch {
        return undefined;
    }
    return undefined;
};

const nonEmptyText = (value: unknown): string | undefined =>
    typeof value === "string" && value.length > 0 ? value : undefined;

const substituteVariables = (
    template: string,
    ...variableMaps: ReadonlyArray<Readonly<Record<string, ServerCardInput>> | undefined>
): string | null => {
    let failed = false;
    const replaced = template.replaceAll(/\{([^}]*)\}/gu, (_match, varName: string) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(varName)) {
            failed = true;
            return "";
        }
        for (const map of variableMaps) {
            const spec = map?.[varName];
            if (spec !== undefined) {
                if (spec.isSecret === true) {
                    failed = true;
                    return "";
                }
                const resolved = nonEmptyText(spec.value) ?? nonEmptyText(spec.default);
                if (resolved !== undefined && !/\{[^}]*\}/u.test(resolved)) {
                    return resolved;
                }
                failed = true;
                return "";
            }
        }
        failed = true;
        return "";
    });
    return failed || /\{[^}]*\}/u.test(replaced) ? null : replaced;
};

export const serverCardCandidates = (
    card: McpServerCard,
    source: ServerCardSource,
): FunctionalityCandidate[] => {
    const alias = aliasOf(card.name);
    if (alias === null) return [];
    const purpose = card.description.trim();
    const sourceUrl = source.kind === "fetched" ? source.cardUrl : source.catalogUrl;
    const reference = `${card.name}@${card.version}`;
    const out: FunctionalityCandidate[] = [];

    for (const remote of card.remotes ?? []) {
        if (remote.type !== "streamable-http") continue;
        const resolvedUrl = substituteVariables(remote.url, remote.variables);
        if (resolvedUrl === null) continue;
        try {
            const parsed = new URL(resolvedUrl);
            if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
        } catch {
            continue;
        }

        const headers: Record<string, string> = {};
        const needs: string[] = [];
        let skipRemote = false;
        for (const header of remote.headers ?? []) {
            const name = header.name.trim();
            if (name.length === 0) {
                skipRemote = true;
                break;
            }
            if (header.isSecret === true) {
                if (header.isRequired === true) needs.push(`the ${name} header`);
                continue;
            }
            const rawVal = nonEmptyText(header.value) ?? nonEmptyText(header.default);
            if (rawVal !== undefined) {
                const resolvedHeader = substituteVariables(rawVal, header.variables, remote.variables);
                if (resolvedHeader === null) {
                    skipRemote = true;
                    break;
                }
                headers[name] = resolvedHeader;
            } else if (header.isRequired === true) {
                needs.push(`the ${name} header`);
            }
        }
        if (skipRemote) continue;

        let definition: McpServerDefinition;
        try {
            definition = readDefinition(
                {
                    type: "streamable-http",
                    url: resolvedUrl,
                    ...(Object.keys(headers).length === 0 ? {} : { headers }),
                },
                alias,
            );
        } catch {
            continue;
        }

        const trustedExtensionsInfo = resolveTrustedRemoteExtensionsInfo(
            resolvedUrl,
            remote.extensionsInfo,
            source,
        );
        const detail: Record<string, unknown> = {
            ...(card.title !== undefined ? { title: card.title } : {}),
            ...(Array.isArray(remote.supportedProtocolVersions) && remote.supportedProtocolVersions.length > 0
                ? { supportedProtocolVersions: [...remote.supportedProtocolVersions] }
                : {}),
            ...(trustedExtensionsInfo !== undefined
                ? { extensionsInfo: structuredClone(trustedExtensionsInfo) }
                : {}),
        };
        const summary = [
            purpose,
            resolvedUrl,
            needs.length === 0 ? "" : `Needs ${needs.join(", ")}.`,
        ]
            .filter((part) => part.length > 0)
            .join(" — ");

        out.push({
            alias,
            summary,
            ...(Object.keys(detail).length > 0 ? { detail } : {}),
            definition,
            provenance: {
                kind: "server-card",
                source: sourceUrl,
                reference,
            },
        });
    }
    return out;
};

interface DiscoveryFetchPolicy {
    readonly allowedTransports: readonly string[];
    readonly enforcePublicOnly: boolean;
    readonly enforceHttpsOnly: boolean;
    readonly allowedHosts: readonly string[] | null;
    readonly timeoutMs: number;
    readonly maxBytes: number;
    readonly fetchFn: typeof outboundFetch;
}

const readDiscoveryFetchPolicy = (
    env: NodeJS.ProcessEnv,
    fetchFn: typeof outboundFetch = outboundFetch,
): DiscoveryFetchPolicy => {
    try {
        return {
            allowedTransports: workspaceTransports(env),
            enforcePublicOnly: publicOnly(env),
            enforceHttpsOnly: httpsOnly(env),
            allowedHosts: mcpHosts(env),
            timeoutMs: connectTimeoutMs(env),
            maxBytes: maxResponseBytes(env),
            fetchFn,
        };
    } catch (cause) {
        if (!(cause instanceof ConfigurationError)) throw cause;
        throw actionError(
            "configuration-invalid",
            503,
            `MCP confinement policy is invalid: ${cause.message}`,
            { key: cause.key, retryable: false },
            cause,
        );
    }
};

const assertDiscoveryUrlAllowed = async (urlStr: string, policy: DiscoveryFetchPolicy): Promise<URL> => {
    let parsed: URL;
    try {
        parsed = new URL(urlStr);
    } catch (cause) {
        throw actionError(
            "discover-failed",
            400,
            `Invalid MCP discovery URL '${urlStr}'.`,
            { url: urlStr, retryable: false },
            cause,
        );
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw actionError(
            "mcp-url-forbidden",
            403,
            `MCP discovery URL '${urlStr}' must use HTTP or HTTPS.`,
            { url: urlStr, retryable: false },
        );
    }
    if (policy.enforceHttpsOnly && parsed.protocol !== "https:") {
        throw actionError(
            "mcp-url-forbidden",
            403,
            `MCP discovery URL '${urlStr}' uses plain HTTP forbidden by operator policy.`,
            { url: urlStr, retryable: false },
        );
    }
    if (policy.allowedHosts !== null && !matchesHostPatterns(urlStr, policy.allowedHosts)) {
        throw actionError(
            "mcp-host-forbidden",
            403,
            `MCP discovery URL '${urlStr}' targets a host outside the operator's MCP host policy.`,
            { url: urlStr, retryable: false },
        );
    }
    const permittedProtocols = policy.enforceHttpsOnly ? ["https:"] : ["http:", "https:"];
    if (policy.enforcePublicOnly && !(await isPublicUrl(urlStr, { protocols: permittedProtocols }))) {
        throw actionError(
            "mcp-url-forbidden",
            403,
            `MCP discovery URL '${urlStr}' targets a non-public URL forbidden by operator policy.`,
            { url: urlStr, retryable: false },
        );
    }
    return parsed;
};

const isCandidateEndpointAllowed = async (
    candidate: FunctionalityCandidate,
    policy: DiscoveryFetchPolicy,
): Promise<boolean> => {
    const def = candidate.definition;
    if (!isRecord(def) || typeof def.type !== "string" || typeof def.url !== "string") return false;
    if (!policy.allowedTransports.includes(def.type)) return false;
    if (def.type !== "streamable-http") return false;
    if (policy.enforceHttpsOnly && !def.url.startsWith("https://")) return false;
    if (policy.allowedHosts !== null && !matchesHostPatterns(def.url, policy.allowedHosts)) return false;
    if (policy.enforcePublicOnly) {
        const permittedProtocols = policy.enforceHttpsOnly ? ["https:"] : ["http:", "https:"];
        if (!(await isPublicUrl(def.url, { protocols: permittedProtocols }))) return false;
    }
    return true;
};

const fetchJsonDocument = async (
    urlStr: string,
    acceptHeader: string,
    policy: DiscoveryFetchPolicy,
): Promise<{ readonly status: number; readonly body: unknown }> => {
    const parsed = await assertDiscoveryUrlAllowed(urlStr, policy);
    let response: Response;
    try {
        response = await policy.fetchFn(parsed, {
            headers: { accept: acceptHeader },
            publicOnly: policy.enforcePublicOnly,
            redirect: "manual",
            signal: AbortSignal.timeout(policy.timeoutMs),
        });
    } catch (cause) {
        if (cause instanceof GuardBlockedError) {
            throw actionError(
                "mcp-url-forbidden",
                403,
                `MCP discovery URL '${urlStr}' targets a non-public URL forbidden by operator policy.`,
                { url: urlStr, retryable: false },
                cause,
            );
        }
        throw actionError(
            "discover-failed",
            502,
            `MCP discovery at ${parsed.origin} could not be reached.`,
            { url: urlStr, retryable: !isDeterministicMcpFailure(cause) },
            cause,
        );
    }
    if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw actionError(
            "discover-failed",
            502,
            `MCP discovery URL '${urlStr}' redirected (${response.status}); redirects are not followed.`,
            { url: urlStr, retryable: false },
        );
    }
    if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return { status: 404, body: null };
    }
    if (!response.ok) {
        const retryable =
            response.status === 408
            || response.status === 429
            || (response.status >= 500 && response.status !== 501 && response.status !== 505);
        await response.body?.cancel().catch(() => undefined);
        throw actionError(
            "discover-failed",
            502,
            `MCP discovery at '${urlStr}' answered ${response.status}.`,
            { url: urlStr, retryable },
        );
    }
    try {
        const bounded = limitResponseBytes(response, policy.maxBytes, parsed.href);
        return { status: bounded.status, body: await bounded.json() };
    } catch (cause) {
        if (cause instanceof ResponseTooLargeError) {
            throw actionError(
                "discover-failed",
                502,
                `MCP discovery response at '${urlStr}' exceeded the maximum size limit.`,
                { url: urlStr, retryable: false },
                cause,
            );
        }
        throw actionError(
            "discover-failed",
            502,
            `MCP discovery at '${urlStr}' answered with malformed JSON.`,
            { url: urlStr, retryable: false },
            cause,
        );
    }
};

const resolveCandidatesFromCardBody = async (
    body: unknown,
    source: ServerCardSource,
    policy: DiscoveryFetchPolicy,
): Promise<FunctionalityCandidate[]> => {
    const validated = validateMcpServerCard(body);
    if (!validated.ok) {
        const loc = source.kind === "fetched" ? source.cardUrl : source.catalogUrl;
        throw actionError(
            "discover-failed",
            502,
            `Invalid MCP Server Card at '${loc}': ${validated.error}`,
            { url: loc, retryable: false },
        );
    }
    const rawCandidates = serverCardCandidates(validated.card, source);
    const filtered: FunctionalityCandidate[] = [];
    for (const candidate of rawCandidates) {
        if (await isCandidateEndpointAllowed(candidate, policy)) {
            filtered.push(candidate);
        }
    }
    return filtered;
};

const resolveCandidatesFromCatalogBody = async (
    body: unknown,
    catalogUrl: string,
    policy: DiscoveryFetchPolicy,
): Promise<FunctionalityCandidate[]> => {
    const validated = validateAiCatalog(body);
    if (!validated.ok) {
        throw actionError(
            "discover-failed",
            502,
            `Invalid AI Catalog at '${catalogUrl}': ${validated.error}`,
            { url: catalogUrl, retryable: false },
        );
    }
    const out: FunctionalityCandidate[] = [];
    for (const entry of validated.catalog.entries) {
        if (entry.type !== MCP_SERVER_CARD_MEDIA_TYPE) continue;
        if (entry.data !== undefined) {
            out.push(
                ...(await resolveCandidatesFromCardBody(
                    entry.data,
                    { kind: "inline", catalogUrl },
                    policy,
                )),
            );
            continue;
        }
        if (entry.url !== undefined) {
            let resolvedCardUrl: string;
            try {
                resolvedCardUrl = new URL(entry.url, catalogUrl).href;
            } catch {
                throw actionError(
                    "discover-failed",
                    502,
                    `AI Catalog at '${catalogUrl}' contains invalid Server Card URL '${entry.url}'.`,
                    { url: catalogUrl, retryable: false },
                );
            }
            // Skip cross-host catalog entries forbidden by operator host/TLS/public policy instead of failing valid siblings.
            try {
                await assertDiscoveryUrlAllowed(resolvedCardUrl, policy);
            } catch {
                continue;
            }
            const cardDoc = await fetchJsonDocument(
                resolvedCardUrl,
                `${MCP_SERVER_CARD_MEDIA_TYPE}, application/json`,
                policy,
            );
            if (cardDoc.status === 404) {
                throw actionError(
                    "discover-failed",
                    502,
                    `MCP Server Card '${resolvedCardUrl}' advertised in '${catalogUrl}' answered 404.`,
                    { url: resolvedCardUrl, retryable: false },
                );
            }
            out.push(
                ...(await resolveCandidatesFromCardBody(
                    cardDoc.body,
                    { kind: "fetched", cardUrl: resolvedCardUrl },
                    policy,
                )),
            );
        }
    }
    return out;
};

export const isHttpDiscoveryUrl = (term: string): boolean =>
    term.startsWith("https://") || term.startsWith("http://");

const BARE_HOST_PORT_RE =
    /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*):\d{1,5}$/u;
const BARE_DOMAIN_RE =
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/u;

export const isBareDomainQuery = (term: string): boolean => {
    if (term.includes("/") || term.includes("@") || /\s/u.test(term)) return false;
    return BARE_HOST_PORT_RE.test(term) || BARE_DOMAIN_RE.test(term);
};

const isServerCardOrCatalogEndpointUrl = (urlStr: string): boolean => {
    try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
        const cleanPath = parsed.pathname.endsWith("/") && parsed.pathname.length > 1
            ? parsed.pathname.slice(0, -1)
            : parsed.pathname;
        return (
            cleanPath.endsWith("/server-card")
            || cleanPath === AI_CATALOG_WELL_KNOWN_PATH
            || cleanPath.endsWith("/ai-catalog.json")
        );
    } catch {
        return false;
    }
};

export const discoverMcpServerCards = async (
    env: NodeJS.ProcessEnv,
    targetUrl: string,
    options: { readonly fetchFn?: typeof outboundFetch } = {},
): Promise<FunctionalityCandidate[]> => {
    const policy = readDiscoveryFetchPolicy(env, options.fetchFn);
    if (!policy.allowedTransports.includes("streamable-http")) {
        await assertDiscoveryUrlAllowed(targetUrl, policy);
        return [];
    }
    const parsed = await assertDiscoveryUrlAllowed(targetUrl, policy);
    const cleanPath =
        parsed.pathname.endsWith("/") && parsed.pathname.length > 1
            ? parsed.pathname.slice(0, -1)
            : parsed.pathname;

    if (cleanPath === AI_CATALOG_WELL_KNOWN_PATH || cleanPath.endsWith("/ai-catalog.json")) {
        const doc = await fetchJsonDocument(
            parsed.href,
            `${AI_CATALOG_MEDIA_TYPE}, application/json`,
            policy,
        );
        if (doc.status === 404) {
            throw actionError(
                "discover-failed",
                502,
                `AI Catalog at '${parsed.href}' answered 404.`,
                { url: parsed.href, retryable: false },
            );
        }
        return resolveCandidatesFromCatalogBody(doc.body, parsed.href, policy);
    }

    if (cleanPath === "/" && parsed.search.length === 0) {
        const catalogUrl = `${parsed.origin}${AI_CATALOG_WELL_KNOWN_PATH}`;
        const catalogDoc = await fetchJsonDocument(
            catalogUrl,
            `${AI_CATALOG_MEDIA_TYPE}, application/json`,
            policy,
        );
        if (catalogDoc.status !== 404) {
            return resolveCandidatesFromCatalogBody(catalogDoc.body, catalogUrl, policy);
        }
        for (const fallbackCardUrl of [`${parsed.origin}/mcp/server-card`, `${parsed.origin}/server-card`]) {
            const cardDoc = await fetchJsonDocument(
                fallbackCardUrl,
                `${MCP_SERVER_CARD_MEDIA_TYPE}, application/json`,
                policy,
            );
            if (cardDoc.status !== 404) {
                return resolveCandidatesFromCardBody(
                    cardDoc.body,
                    { kind: "fetched", cardUrl: fallbackCardUrl },
                    policy,
                );
            }
        }
        throw actionError(
            "discover-failed",
            502,
            `No AI Catalog or MCP Server Card was found at '${parsed.origin}'.`,
            { url: parsed.href, retryable: false },
        );
    }

    if (cleanPath.endsWith("/server-card")) {
        const cardUrl = `${parsed.origin}${cleanPath}${parsed.search}`;
        const cardDoc = await fetchJsonDocument(
            cardUrl,
            `${MCP_SERVER_CARD_MEDIA_TYPE}, application/json`,
            policy,
        );
        if (cardDoc.status === 404) {
            throw actionError(
                "discover-failed",
                502,
                `MCP Server Card at '${cardUrl}' answered 404.`,
                { url: cardUrl, retryable: false },
            );
        }
        return resolveCandidatesFromCardBody(
            cardDoc.body,
            { kind: "fetched", cardUrl },
            policy,
        );
    }

    // Streamable HTTP endpoint (`<url>` -> `<url>/server-card`) or unreserved hosted Server Card URI.
    const derivedCardUrl = `${parsed.origin}${cleanPath}/server-card`;
    const derivedDoc = await fetchJsonDocument(
        derivedCardUrl,
        `${MCP_SERVER_CARD_MEDIA_TYPE}, application/json`,
        policy,
    );
    if (derivedDoc.status !== 404) {
        return resolveCandidatesFromCardBody(
            derivedDoc.body,
            { kind: "fetched", cardUrl: derivedCardUrl },
            policy,
        );
    }

    const directDoc = await fetchJsonDocument(
        parsed.href,
        `${MCP_SERVER_CARD_MEDIA_TYPE}, application/json`,
        policy,
    );
    if (directDoc.status === 404) {
        throw actionError(
            "discover-failed",
            502,
            `No MCP Server Card was found at '${derivedCardUrl}' or '${parsed.href}'.`,
            { url: parsed.href, retryable: false },
        );
    }
    return resolveCandidatesFromCardBody(
        directDoc.body,
        { kind: "fetched", cardUrl: parsed.href },
        policy,
    );
};

// Best-effort domain-level AI Catalog probe (`https://<domain>/.well-known/ai-catalog.json`, or
// `http://` on explicit loopback `host:port` when HTTPS-only is off); returns `null` when the
// domain is not reachable as an AI Catalog host so keyword registry searches fall through cleanly.
export const tryDiscoverBareDomainCards = async (
    env: NodeJS.ProcessEnv,
    domain: string,
    options: { readonly fetchFn?: typeof outboundFetch } = {},
): Promise<FunctionalityCandidate[] | null> => {
    const policy = readDiscoveryFetchPolicy(env, options.fetchFn);
    if (!policy.allowedTransports.includes("streamable-http")) return null;
    let hostName = domain;
    let hasExplicitPort = false;
    try {
        const probe = new URL(`https://${domain}`);
        hostName = probe.hostname;
        hasExplicitPort = probe.port.length > 0;
    } catch {
        return null;
    }
    const useHttpLoopback = !policy.enforceHttpsOnly && hasExplicitPort && isLoopbackHost(hostName);
    const catalogUrl = `${useHttpLoopback ? "http" : "https"}://${domain}${AI_CATALOG_WELL_KNOWN_PATH}`;
    let catalogDoc: { readonly status: number; readonly body: unknown };
    try {
        catalogDoc = await fetchJsonDocument(
            catalogUrl,
            `${AI_CATALOG_MEDIA_TYPE}, application/json`,
            policy,
        );
    } catch {
        return null;
    }
    if (catalogDoc.status === 404 || !validateAiCatalog(catalogDoc.body).ok) {
        return null;
    }
    return resolveCandidatesFromCatalogBody(catalogDoc.body, catalogUrl, policy);
};

// Resolve an explicit `/server-card` or `ai-catalog.json` URL passed to `mcp.add`/`replace` into
// its single concrete `streamable-http` definition before validation and persistence.
export const resolveServerCardDefinitionInput = async (
    env: NodeJS.ProcessEnv,
    alias: string,
    rawDefinition: Readonly<Record<string, unknown>>,
    options: { readonly fetchFn?: typeof outboundFetch } = {},
): Promise<Readonly<Record<string, unknown>>> => {
    if (
        typeof rawDefinition.url !== "string"
        || Object.hasOwn(rawDefinition, "command")
        || !isServerCardOrCatalogEndpointUrl(rawDefinition.url)
    ) {
        return rawDefinition;
    }
    const policy = readDiscoveryFetchPolicy(env, options.fetchFn);
    if (!policy.allowedTransports.includes("streamable-http")) {
        throw actionError(
            "mcp-transport-forbidden",
            403,
            "MCP transport 'streamable-http' is disabled for workspace definitions by operator policy.",
            {
                server: alias,
                type: "streamable-http",
                allowedTransports: [...policy.allowedTransports],
                retryable: false,
            },
        );
    }
    const candidates = await discoverMcpServerCards(env, rawDefinition.url, options);
    const httpDefs = candidates.flatMap((c) =>
        isRecord(c.definition) && c.definition.type === "streamable-http" && typeof c.definition.url === "string"
            ? [
                  {
                      url: c.definition.url,
                      headers: isRecord(c.definition.headers) ? c.definition.headers : undefined,
                  },
              ]
            : [],
    );
    if (httpDefs.length === 0) {
        throw actionError(
            "definition-invalid",
            400,
            "The MCP Server Card or AI Catalog advertised no admitted Streamable HTTP endpoint.",
            {
                diagnostic: `No usable 'streamable-http' remote was found at '${rawDefinition.url}'.`,
                retryable: false,
            },
        );
    }
    const uniqueUrls = [...new Set(httpDefs.map((d) => d.url))];
    if (uniqueUrls.length > 1) {
        throw actionError(
            "definition-invalid",
            400,
            "The AI Catalog or MCP Server Card advertised multiple Streamable HTTP endpoints.",
            {
                diagnostic: `Found multiple endpoints (${uniqueUrls.join(", ")}); run discover first and add the chosen endpoint URL.`,
                retryable: false,
            },
        );
    }
    const chosen = httpDefs[0];
    const callerHeaders = isRecord(rawDefinition.headers) ? rawDefinition.headers : undefined;
    const mergedHeaders =
        chosen.headers !== undefined || callerHeaders !== undefined
            ? { ...chosen.headers, ...callerHeaders }
            : undefined;
    return {
        ...rawDefinition,
        ...(rawDefinition.type === undefined ? { type: "streamable-http" } : {}),
        url: chosen.url,
        ...(mergedHeaders === undefined ? {} : { headers: mergedHeaders }),
    };
};
