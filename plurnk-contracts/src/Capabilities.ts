// {§credential-authority} {§http-admission} {§session-capability-scope}
// Runtime-neutral principal and session capability semilattice shared by auth admission and VM dispatch.

export const NEUTRAL_IDENTITY_SCOPES = ["openid", "profile", "email", "offline_access"] as const;
export const HOST_EXEC_RUNTIMES = ["sh", "js", "python3"] as const;

export type HostExecRuntime = (typeof HOST_EXEC_RUNTIMES)[number];
export type FileAccessLevel = "none" | "read" | "write";
export type NetAccessLevel = "none" | "read" | "write";
export type WorkspaceFileAccessLevel = "read" | "write";
export type GrantedFileCapability = "files:read" | "files:write";

/**
 * Canonical workspace-local session capability envelope:
 * - `null` represents unattenuated full workspace authority (`acp`).
 * - `readonly string[]` represents a sorted, minimal set of granted capability tokens
 *   (`[]` = hermetic session with zero `files`/`exec`/`mcp`/`net` I/O).
 */
export type SessionCapabilityScope = readonly string[] | null;

export type ParsedCapabilityScope =
    | { readonly kind: "acp"; readonly raw: string }
    | { readonly kind: "acp-workspace"; readonly raw: string; readonly workspaceId: number }
    | { readonly kind: "session-all"; readonly raw: string }
    | { readonly kind: "session-workspace"; readonly raw: string; readonly workspaceId: number }
    | { readonly kind: "files-all"; readonly raw: string; readonly access: WorkspaceFileAccessLevel }
    | {
          readonly kind: "files-workspace";
          readonly raw: string;
          readonly access: WorkspaceFileAccessLevel;
          readonly workspaceId: number;
      }
    | { readonly kind: "exec-all"; readonly raw: string }
    | { readonly kind: "exec-runtime"; readonly raw: string; readonly runtime: HostExecRuntime }
    | { readonly kind: "mcp-all"; readonly raw: string }
    | { readonly kind: "mcp-server"; readonly raw: string; readonly server: string }
    | { readonly kind: "mcp-tool"; readonly raw: string; readonly server: string; readonly tool: string }
    | { readonly kind: "net"; readonly raw: string; readonly access: WorkspaceFileAccessLevel }
    | { readonly kind: "neutral"; readonly raw: string }
    | { readonly kind: "malformed"; readonly raw: string };

export interface PrincipalCapabilities {
    readonly fullAuthority: boolean;
    readonly acp: boolean;
    readonly acpWorkspaces: ReadonlySet<number>;
    readonly sessionAll: boolean;
    readonly sessionWorkspaces: ReadonlySet<number>;
    readonly filesAll: FileAccessLevel;
    readonly filesByWorkspace: ReadonlyMap<number, WorkspaceFileAccessLevel>;
    readonly execAll: boolean;
    readonly execRuntimes: ReadonlySet<HostExecRuntime>;
    readonly mcpAll: boolean;
    readonly mcpServers: ReadonlySet<string>;
    readonly mcpToolsByServer: ReadonlyMap<string, ReadonlySet<string>>;
    readonly netAccess: NetAccessLevel;
    readonly hasRecognizedCapability: boolean;
    readonly malformedScopes: readonly string[];
}

export type CapabilityEvaluationResult =
    | { readonly ok: true; readonly capabilities: PrincipalCapabilities }
    | {
          readonly ok: false;
          readonly reason: "malformed-capability-scope";
          readonly malformedScopes: readonly string[];
          readonly requiredScopes: readonly string[];
      }
    | {
          readonly ok: false;
          readonly reason: "missing-capability-scope";
          readonly requiredScopes: readonly string[];
      };

export type SessionCapabilityNormalizationResult =
    | { readonly ok: true; readonly scope: SessionCapabilityScope }
    | { readonly ok: false; readonly malformedScopes: readonly string[] };

const CAPABILITY_NAMESPACES: ReadonlySet<string> = new Set([
    "acp",
    "session",
    "files",
    "exec",
    "mcp",
    "net",
]);
const HOST_EXEC_RUNTIME_SET: ReadonlySet<string> = new Set(HOST_EXEC_RUNTIMES);
const POSITIVE_WORKSPACE_ID = /^[1-9]\d*$/u;
const MCP_SERVER_TOKEN = /^[a-z][a-z0-9_-]*$/u;
// RFC 6749 nqchar without `:` (`0x3a`) so `mcp:<server>:<tool>` splits unambiguously while allowing `/`, `.`, `-`, `_`.
const MCP_TOOL_TOKEN = /^[\x21\x23-\x39\x3b-\x5b\x5d-\x7e]{1,128}$/u;

const maxAccess = (a: FileAccessLevel, b: FileAccessLevel): FileAccessLevel => {
    if (a === "write" || b === "write") return "write";
    if (a === "read" || b === "read") return "read";
    return "none";
};

const minAccess = (a: FileAccessLevel, b: FileAccessLevel): FileAccessLevel => {
    if (a === "none" || b === "none") return "none";
    if (a === "read" || b === "read") return "read";
    return "write";
};

const maxWorkspaceAccess = (
    a: WorkspaceFileAccessLevel | undefined,
    b: WorkspaceFileAccessLevel,
): WorkspaceFileAccessLevel => (a === "write" || b === "write" ? "write" : "read");

const parsePositiveWorkspaceId = (segment: string | undefined): number | null => {
    if (segment === undefined || !POSITIVE_WORKSPACE_ID.test(segment)) return null;
    const id = Number(segment);
    return Number.isSafeInteger(id) && id >= 1 ? id : null;
};

const isHostExecRuntime = (value: string | undefined): value is HostExecRuntime =>
    value !== undefined && HOST_EXEC_RUNTIME_SET.has(value);

export const isCapabilityNamespaceScope = (scope: string): boolean => {
    const colon = scope.indexOf(":");
    const prefix = (colon === -1 ? scope : scope.slice(0, colon)).toLowerCase();
    return CAPABILITY_NAMESPACES.has(prefix);
};

export const parseCapabilityScope = (raw: string): ParsedCapabilityScope => {
    if (raw.length === 0 || /\s/u.test(raw)) {
        const trimmed = raw.trim();
        const tokens = trimmed.length > 0 ? trimmed.split(/\s+/u) : [];
        return tokens.some((token) => isCapabilityNamespaceScope(token))
            ? { kind: "malformed", raw }
            : { kind: "neutral", raw };
    }
    const segments = raw.split(":");
    const head = segments[0];
    if (head === "acp") {
        if (segments.length === 1) return { kind: "acp", raw };
        if (segments.length === 2) {
            const workspaceId = parsePositiveWorkspaceId(segments[1]);
            if (workspaceId !== null) return { kind: "acp-workspace", raw, workspaceId };
        }
        return { kind: "malformed", raw };
    }
    if (head === "session") {
        if (segments.length === 1) return { kind: "session-all", raw };
        if (segments.length === 2) {
            const workspaceId = parsePositiveWorkspaceId(segments[1]);
            if (workspaceId !== null) return { kind: "session-workspace", raw, workspaceId };
        }
        return { kind: "malformed", raw };
    }
    if (head === "files") {
        const access = segments[1];
        if (access !== "read" && access !== "write") {
            return { kind: "malformed", raw };
        }
        if (segments.length === 2) {
            return { kind: "files-all", raw, access };
        }
        if (segments.length === 3) {
            const workspaceId = parsePositiveWorkspaceId(segments[2]);
            if (workspaceId !== null) {
                return { kind: "files-workspace", raw, access, workspaceId };
            }
        }
        return { kind: "malformed", raw };
    }
    if (head === "exec") {
        if (segments.length === 1) return { kind: "exec-all", raw };
        if (segments.length === 2 && isHostExecRuntime(segments[1])) {
            return { kind: "exec-runtime", raw, runtime: segments[1] };
        }
        return { kind: "malformed", raw };
    }
    if (head === "mcp") {
        if (segments.length === 1) return { kind: "mcp-all", raw };
        const server = segments[1];
        if (server === undefined || server === "plurnk" || !MCP_SERVER_TOKEN.test(server)) {
            return { kind: "malformed", raw };
        }
        if (segments.length === 2) {
            return { kind: "mcp-server", raw, server };
        }
        if (segments.length === 3 && segments[2] !== undefined && MCP_TOOL_TOKEN.test(segments[2])) {
            return { kind: "mcp-tool", raw, server, tool: segments[2] };
        }
        return { kind: "malformed", raw };
    }
    if (head === "net") {
        if (segments.length === 1) return { kind: "net", raw, access: "write" };
        if (segments.length === 2 && (segments[1] === "read" || segments[1] === "write")) {
            return { kind: "net", raw, access: segments[1] };
        }
        return { kind: "malformed", raw };
    }
    if (head !== undefined && isCapabilityNamespaceScope(head)) {
        return { kind: "malformed", raw };
    }
    return { kind: "neutral", raw };
};

export const isMalformedCapabilityScope = (scope: string): boolean =>
    parseCapabilityScope(scope).kind === "malformed";

const isRecognizedParsedCapability = (parsed: ParsedCapabilityScope): boolean =>
    parsed.kind !== "neutral" && parsed.kind !== "malformed";

export const configuredCapabilityScopes = (scopesSupported: readonly string[] | undefined): readonly string[] => {
    if (scopesSupported === undefined) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of scopesSupported) {
        const parsed = parseCapabilityScope(raw);
        if (isRecognizedParsedCapability(parsed) && !seen.has(parsed.raw)) {
            seen.add(parsed.raw);
            out.push(parsed.raw);
        }
    }
    return out;
};

export const hasConfiguredCapabilityScopes = (scopesSupported: readonly string[] | undefined): boolean =>
    configuredCapabilityScopes(scopesSupported).length > 0;

export const evaluatePrincipalCapabilities = (
    scopes: readonly string[] | undefined,
    options: { readonly scopesSupported?: readonly string[] } = {},
): CapabilityEvaluationResult => {
    const configuredCaps = configuredCapabilityScopes(options.scopesSupported);
    const malformedScopes: string[] = [];
    let hasRecognizedCapability = false;
    let hasAcp = false;
    const acpWorkspaces = new Set<number>();
    let sessionAll = false;
    const sessionWorkspaces = new Set<number>();
    let filesAll: FileAccessLevel = "none";
    const filesByWorkspace = new Map<number, WorkspaceFileAccessLevel>();
    let execAll = false;
    const execRuntimes = new Set<HostExecRuntime>();
    let mcpAll = false;
    const mcpServers = new Set<string>();
    const mutableMcpTools = new Map<string, Set<string>>();
    let netAccess: NetAccessLevel = "none";

    if (scopes !== undefined) {
        for (const raw of scopes) {
            const parsed = parseCapabilityScope(raw);
            switch (parsed.kind) {
                case "malformed":
                    malformedScopes.push(raw);
                    break;
                case "acp":
                    hasRecognizedCapability = true;
                    hasAcp = true;
                    break;
                case "acp-workspace":
                    hasRecognizedCapability = true;
                    acpWorkspaces.add(parsed.workspaceId);
                    break;
                case "session-all":
                    hasRecognizedCapability = true;
                    sessionAll = true;
                    break;
                case "session-workspace":
                    hasRecognizedCapability = true;
                    sessionWorkspaces.add(parsed.workspaceId);
                    break;
                case "files-all":
                    hasRecognizedCapability = true;
                    filesAll = maxAccess(filesAll, parsed.access);
                    break;
                case "files-workspace":
                    hasRecognizedCapability = true;
                    filesByWorkspace.set(
                        parsed.workspaceId,
                        maxWorkspaceAccess(filesByWorkspace.get(parsed.workspaceId), parsed.access),
                    );
                    break;
                case "exec-all":
                    hasRecognizedCapability = true;
                    execAll = true;
                    break;
                case "exec-runtime":
                    hasRecognizedCapability = true;
                    execRuntimes.add(parsed.runtime);
                    break;
                case "mcp-all":
                    hasRecognizedCapability = true;
                    mcpAll = true;
                    break;
                case "mcp-server":
                    hasRecognizedCapability = true;
                    mcpServers.add(parsed.server);
                    break;
                case "mcp-tool": {
                    hasRecognizedCapability = true;
                    let tools = mutableMcpTools.get(parsed.server);
                    if (tools === undefined) {
                        tools = new Set<string>();
                        mutableMcpTools.set(parsed.server, tools);
                    }
                    tools.add(parsed.tool);
                    break;
                }
                case "net":
                    hasRecognizedCapability = true;
                    netAccess = maxAccess(netAccess, parsed.access);
                    break;
                case "neutral":
                    break;
            }
        }
    }

    if (malformedScopes.length > 0) {
        return {
            ok: false,
            reason: "malformed-capability-scope",
            malformedScopes,
            requiredScopes: configuredCaps.length > 0 ? configuredCaps : ["acp", "files:read", "files:write"],
        };
    }

    if (!hasRecognizedCapability) {
        if (configuredCaps.length > 0) {
            return {
                ok: false,
                reason: "missing-capability-scope",
                requiredScopes: configuredCaps,
            };
        }
        return {
            ok: true,
            capabilities: {
                fullAuthority: true,
                acp: true,
                acpWorkspaces: new Set(),
                sessionAll: true,
                sessionWorkspaces: new Set(),
                filesAll: "write",
                filesByWorkspace: new Map(),
                execAll: true,
                execRuntimes: new Set(),
                mcpAll: true,
                mcpServers: new Set(),
                mcpToolsByServer: new Map(),
                netAccess: "write",
                hasRecognizedCapability: false,
                malformedScopes: [],
            },
        };
    }

    const mcpToolsByServer = new Map<string, ReadonlySet<string>>();
    for (const [server, tools] of mutableMcpTools) {
        if (!mcpServers.has(server)) {
            mcpToolsByServer.set(server, tools);
        }
    }

    if (hasAcp) {
        return {
            ok: true,
            capabilities: {
                fullAuthority: true,
                acp: true,
                acpWorkspaces,
                sessionAll: true,
                sessionWorkspaces,
                filesAll: "write",
                filesByWorkspace,
                execAll: true,
                execRuntimes,
                mcpAll: true,
                mcpServers,
                mcpToolsByServer,
                netAccess: "write",
                hasRecognizedCapability: true,
                malformedScopes: [],
            },
        };
    }

    return {
        ok: true,
        capabilities: {
            fullAuthority: false,
            acp: false,
            acpWorkspaces,
            sessionAll,
            sessionWorkspaces,
            filesAll,
            filesByWorkspace,
            execAll,
            execRuntimes,
            mcpAll,
            mcpServers,
            mcpToolsByServer,
            netAccess,
            hasRecognizedCapability: true,
            malformedScopes: [],
        },
    };
};

export const isWorkspaceFullAuthority = (
    capabilities: PrincipalCapabilities,
    workspaceId: number,
): boolean =>
    capabilities.acp ||
    capabilities.fullAuthority ||
    capabilities.acpWorkspaces.has(workspaceId);

export const hasAnySessionAccess = (capabilities: PrincipalCapabilities): boolean =>
    capabilities.acp ||
    capabilities.fullAuthority ||
    capabilities.acpWorkspaces.size > 0 ||
    capabilities.sessionAll ||
    capabilities.sessionWorkspaces.size > 0;

export const hasWorkspaceSessionAccess = (
    capabilities: PrincipalCapabilities,
    workspaceId: number,
): boolean =>
    isWorkspaceFullAuthority(capabilities, workspaceId) ||
    capabilities.sessionAll ||
    capabilities.sessionWorkspaces.has(workspaceId);

export const effectiveWorkspaceFileAccess = (
    capabilities: PrincipalCapabilities,
    workspaceId: number,
): FileAccessLevel => {
    if (isWorkspaceFullAuthority(capabilities, workspaceId)) return "write";
    return maxAccess(capabilities.filesAll, capabilities.filesByWorkspace.get(workspaceId) ?? "none");
};

export const satisfiesCapabilityScope = (
    capabilities: PrincipalCapabilities,
    requiredScope: string,
): boolean => {
    const parsed = parseCapabilityScope(requiredScope);
    switch (parsed.kind) {
        case "acp":
            return capabilities.acp || capabilities.fullAuthority;
        case "acp-workspace":
            return isWorkspaceFullAuthority(capabilities, parsed.workspaceId);
        case "session-all":
            return capabilities.acp || capabilities.fullAuthority || capabilities.sessionAll;
        case "session-workspace":
            return hasWorkspaceSessionAccess(capabilities, parsed.workspaceId);
        case "files-all":
            if (capabilities.acp || capabilities.fullAuthority) return true;
            return parsed.access === "read"
                ? capabilities.filesAll === "read" || capabilities.filesAll === "write"
                : capabilities.filesAll === "write";
        case "files-workspace": {
            const level = effectiveWorkspaceFileAccess(capabilities, parsed.workspaceId);
            return parsed.access === "read"
                ? level === "read" || level === "write"
                : level === "write";
        }
        case "exec-all":
            return capabilities.acp || capabilities.fullAuthority || capabilities.execAll;
        case "exec-runtime":
            return (
                capabilities.acp ||
                capabilities.fullAuthority ||
                capabilities.execAll ||
                capabilities.execRuntimes.has(parsed.runtime)
            );
        case "mcp-all":
            return capabilities.acp || capabilities.fullAuthority || capabilities.mcpAll;
        case "mcp-server":
            return (
                capabilities.acp ||
                capabilities.fullAuthority ||
                capabilities.mcpAll ||
                capabilities.mcpServers.has(parsed.server)
            );
        case "mcp-tool":
            return (
                capabilities.acp ||
                capabilities.fullAuthority ||
                capabilities.mcpAll ||
                capabilities.mcpServers.has(parsed.server) ||
                capabilities.mcpToolsByServer.get(parsed.server)?.has(parsed.tool) === true
            );
        case "net":
            if (capabilities.acp || capabilities.fullAuthority) return true;
            return parsed.access === "read"
                ? capabilities.netAccess === "read" || capabilities.netAccess === "write"
                : capabilities.netAccess === "write";
        case "neutral":
        case "malformed":
            return false;
    }
};

export const satisfiesAnyCapabilityScope = (
    capabilities: PrincipalCapabilities,
    requiredScopes: readonly string[],
): boolean => requiredScopes.some((scope) => satisfiesCapabilityScope(capabilities, scope));

export const listGrantedWorkspaceFileCapabilities = (
    capabilities: PrincipalCapabilities,
    workspaceId: number,
): readonly GrantedFileCapability[] => {
    const level = effectiveWorkspaceFileAccess(capabilities, workspaceId);
    if (level === "write") return ["files:read", "files:write"];
    if (level === "read") return ["files:read"];
    return [];
};

interface StructuredSessionGrants {
    files: FileAccessLevel;
    execAll: boolean;
    readonly execRuntimes: Set<HostExecRuntime>;
    mcpAll: boolean;
    readonly mcpServers: Set<string>;
    readonly mcpTools: Map<string, Set<string>>;
    net: NetAccessLevel;
}

const emptyStructuredGrants = (): StructuredSessionGrants => ({
    files: "none",
    execAll: false,
    execRuntimes: new Set(),
    mcpAll: false,
    mcpServers: new Set(),
    mcpTools: new Map(),
    net: "none",
});

const emitCanonicalGrantTokens = (grants: StructuredSessionGrants): readonly string[] => {
    const out: string[] = [];
    if (grants.files === "write") out.push("files:write");
    else if (grants.files === "read") out.push("files:read");

    if (grants.execAll) {
        out.push("exec");
    } else {
        for (const rt of [...grants.execRuntimes].toSorted()) {
            out.push(`exec:${rt}`);
        }
    }

    if (grants.mcpAll) {
        out.push("mcp");
    } else {
        for (const server of [...grants.mcpServers].toSorted()) {
            out.push(`mcp:${server}`);
        }
        const toolServers = [...grants.mcpTools.keys()].toSorted();
        for (const server of toolServers) {
            if (grants.mcpServers.has(server)) continue;
            const tools = grants.mcpTools.get(server);
            if (tools === undefined) continue;
            for (const tool of [...tools].toSorted()) {
                out.push(`mcp:${server}:${tool}`);
            }
        }
    }

    if (grants.net === "write") out.push("net");
    else if (grants.net === "read") out.push("net:read");

    return out.toSorted();
};

/**
 * Validate and canonicalize a requested session capability envelope (`work` / `fork` `scopes` or
 * ACP `_meta.plurnk.scopes`).
 * - `null` or `undefined` means "inherit / unattenuated" (`null`).
 * - `["acp"]` canonicalizes to `null` (full workspace authority).
 * - Workspace-qualified transport suffixes (`:12`) and neutral non-capability tokens are rejected
 *   so every token in a session's `scopes` list names a deterministic VM capability.
 */
export const normalizeSessionCapabilityScope = (
    scopes: readonly string[] | null | undefined,
): SessionCapabilityNormalizationResult => {
    if (scopes === null || scopes === undefined) {
        return { ok: true, scope: null };
    }
    const malformedScopes: string[] = [];
    let fullWorkspaceAuthority = false;
    const grants = emptyStructuredGrants();

    for (const raw of scopes) {
        if (typeof raw !== "string") {
            malformedScopes.push(String(raw));
            continue;
        }
        const parsed = parseCapabilityScope(raw);
        switch (parsed.kind) {
            case "acp":
                fullWorkspaceAuthority = true;
                break;
            case "session-all":
                break;
            case "files-all":
                grants.files = maxAccess(grants.files, parsed.access);
                break;
            case "exec-all":
                grants.execAll = true;
                break;
            case "exec-runtime":
                grants.execRuntimes.add(parsed.runtime);
                break;
            case "mcp-all":
                grants.mcpAll = true;
                break;
            case "mcp-server":
                grants.mcpServers.add(parsed.server);
                break;
            case "mcp-tool": {
                let tools = grants.mcpTools.get(parsed.server);
                if (tools === undefined) {
                    tools = new Set();
                    grants.mcpTools.set(parsed.server, tools);
                }
                tools.add(parsed.tool);
                break;
            }
            case "net":
                grants.net = maxAccess(grants.net, parsed.access);
                break;
            case "acp-workspace":
            case "session-workspace":
            case "files-workspace":
            case "neutral":
            case "malformed":
                malformedScopes.push(raw);
                break;
        }
    }

    if (malformedScopes.length > 0) {
        return { ok: false, malformedScopes };
    }
    if (fullWorkspaceAuthority) {
        return { ok: true, scope: null };
    }
    return { ok: true, scope: emitCanonicalGrantTokens(grants) };
};

export const serializeSessionCapabilityScope = (scope: SessionCapabilityScope): string | null => {
    if (scope === null) return null;
    const normalized = normalizeSessionCapabilityScope(scope);
    if (!normalized.ok) {
        throw new Error(`Invalid session capability scope: ${normalized.malformedScopes.join(", ")}`);
    }
    return normalized.scope === null ? null : JSON.stringify(normalized.scope);
};

export const parseStoredSessionCapabilityScope = (
    stored: string | null | undefined,
): SessionCapabilityScope => {
    if (stored === null || stored === undefined) return null;
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed) || !parsed.every((item): item is string => typeof item === "string")) {
        throw new Error("Stored session capability_scope must be a JSON string array or NULL.");
    }
    const normalized = normalizeSessionCapabilityScope(parsed);
    if (!normalized.ok) {
        throw new Error(`Stored session capability_scope contains invalid token(s): ${normalized.malformedScopes.join(", ")}`);
    }
    return normalized.scope;
};

const toStructuredGrants = (scope: readonly string[]): StructuredSessionGrants => {
    const grants = emptyStructuredGrants();
    for (const token of scope) {
        const parsed = parseCapabilityScope(token);
        switch (parsed.kind) {
            case "files-all":
                grants.files = maxAccess(grants.files, parsed.access);
                break;
            case "exec-all":
                grants.execAll = true;
                break;
            case "exec-runtime":
                grants.execRuntimes.add(parsed.runtime);
                break;
            case "mcp-all":
                grants.mcpAll = true;
                break;
            case "mcp-server":
                grants.mcpServers.add(parsed.server);
                break;
            case "mcp-tool": {
                let tools = grants.mcpTools.get(parsed.server);
                if (tools === undefined) {
                    tools = new Set();
                    grants.mcpTools.set(parsed.server, tools);
                }
                tools.add(parsed.tool);
                break;
            }
            case "net":
                grants.net = maxAccess(grants.net, parsed.access);
                break;
            default:
                break;
        }
    }
    return grants;
};

/**
 * Greatest lower bound (meet `a ⊓ b`) in the session capability semilattice.
 */
export const intersectSessionCapabilityScopes = (
    a: SessionCapabilityScope,
    b: SessionCapabilityScope,
): SessionCapabilityScope => {
    const normA = normalizeSessionCapabilityScope(a);
    const normB = normalizeSessionCapabilityScope(b);
    const canonA = normA.ok ? normA.scope : [];
    const canonB = normB.ok ? normB.scope : [];
    if (canonA === null) return canonB;
    if (canonB === null) return canonA;

    const ga = toStructuredGrants(canonA);
    const gb = toStructuredGrants(canonB);
    const out = emptyStructuredGrants();

    out.files = minAccess(ga.files, gb.files);
    out.net = minAccess(ga.net, gb.net);

    if (ga.execAll && gb.execAll) {
        out.execAll = true;
    } else if (ga.execAll) {
        for (const rt of gb.execRuntimes) out.execRuntimes.add(rt);
    } else if (gb.execAll) {
        for (const rt of ga.execRuntimes) out.execRuntimes.add(rt);
    } else {
        for (const rt of ga.execRuntimes) {
            if (gb.execRuntimes.has(rt)) out.execRuntimes.add(rt);
        }
    }

    if (ga.mcpAll && gb.mcpAll) {
        out.mcpAll = true;
    } else {
        const servers = new Set<string>([
            ...ga.mcpServers,
            ...gb.mcpServers,
            ...ga.mcpTools.keys(),
            ...gb.mcpTools.keys(),
        ]);
        for (const server of servers) {
            const aFull = ga.mcpAll || ga.mcpServers.has(server);
            const bFull = gb.mcpAll || gb.mcpServers.has(server);
            if (aFull && bFull) {
                out.mcpServers.add(server);
            } else if (aFull) {
                const bTools = gb.mcpTools.get(server);
                if (bTools !== undefined && bTools.size > 0) {
                    out.mcpTools.set(server, new Set(bTools));
                }
            } else if (bFull) {
                const aTools = ga.mcpTools.get(server);
                if (aTools !== undefined && aTools.size > 0) {
                    out.mcpTools.set(server, new Set(aTools));
                }
            } else {
                const aTools = ga.mcpTools.get(server);
                const bTools = gb.mcpTools.get(server);
                if (aTools !== undefined && bTools !== undefined) {
                    const shared = new Set<string>();
                    for (const tool of aTools) {
                        if (bTools.has(tool)) shared.add(tool);
                    }
                    if (shared.size > 0) out.mcpTools.set(server, shared);
                }
            }
        }
    }

    return emitCanonicalGrantTokens(out);
};

/**
 * Partial order (`child ⊆ parent`) in the session capability semilattice.
 */
export const isSessionCapabilitySubset = (
    child: SessionCapabilityScope,
    parent: SessionCapabilityScope,
): boolean => {
    const normParent = normalizeSessionCapabilityScope(parent);
    const normChild = normalizeSessionCapabilityScope(child);
    if (!normParent.ok || !normChild.ok) return false;
    if (normParent.scope === null) return true;
    if (normChild.scope === null) return false;
    const meet = intersectSessionCapabilityScopes(normChild.scope, normParent.scope);
    if (meet === null || meet.length !== normChild.scope.length) return false;
    return meet.every((token, index) => token === normChild.scope![index]);
};

/**
 * Project an inbound authenticated principal's capabilities onto a specific workspace's session ceiling.
 * Passive `files:*`-only principals return `{ allowed: false }` so they cannot drive model sessions or `/mcp`.
 */
export const deriveWorkspaceSessionCapabilityScope = (
    capabilities: PrincipalCapabilities,
    workspaceId: number,
): { readonly allowed: true; readonly scope: SessionCapabilityScope } | { readonly allowed: false } => {
    if (!hasWorkspaceSessionAccess(capabilities, workspaceId)) {
        return { allowed: false };
    }
    if (isWorkspaceFullAuthority(capabilities, workspaceId)) {
        return { allowed: true, scope: null };
    }
    const grants = emptyStructuredGrants();
    grants.files = effectiveWorkspaceFileAccess(capabilities, workspaceId);
    grants.execAll = capabilities.execAll;
    for (const rt of capabilities.execRuntimes) grants.execRuntimes.add(rt);
    grants.mcpAll = capabilities.mcpAll;
    for (const server of capabilities.mcpServers) grants.mcpServers.add(server);
    for (const [server, tools] of capabilities.mcpToolsByServer) {
        if (!grants.mcpServers.has(server) && tools.size > 0) {
            grants.mcpTools.set(server, new Set(tools));
        }
    }
    grants.net = capabilities.netAccess;
    return { allowed: true, scope: emitCanonicalGrantTokens(grants) };
};

export const sessionFileAccess = (scope: SessionCapabilityScope): FileAccessLevel => {
    if (scope === null) return "write";
    return toStructuredGrants(scope).files;
};

export const sessionAllowsFiles = (
    scope: SessionCapabilityScope,
    required: WorkspaceFileAccessLevel,
): boolean => {
    const level = sessionFileAccess(scope);
    return required === "read" ? level === "read" || level === "write" : level === "write";
};

export const sessionAllowsHostExec = (
    scope: SessionCapabilityScope,
    runtime: string,
): boolean => {
    if (scope === null) return true;
    if (!isHostExecRuntime(runtime)) return false;
    const grants = toStructuredGrants(scope);
    return grants.execAll || grants.execRuntimes.has(runtime);
};

export const sessionAllowsMcpServer = (
    scope: SessionCapabilityScope,
    server: string,
): boolean => {
    if (scope === null) return true;
    const grants = toStructuredGrants(scope);
    return grants.mcpAll || grants.mcpServers.has(server);
};

export const sessionAllowsMcpTool = (
    scope: SessionCapabilityScope,
    server: string,
    tool: string,
): boolean => {
    if (scope === null) return true;
    const grants = toStructuredGrants(scope);
    return (
        grants.mcpAll ||
        grants.mcpServers.has(server) ||
        grants.mcpTools.get(server)?.has(tool) === true
    );
};

export const sessionAllowsAnyMcpToolOnServer = (
    scope: SessionCapabilityScope,
    server: string,
): boolean => {
    if (scope === null) return true;
    const grants = toStructuredGrants(scope);
    return (
        grants.mcpAll ||
        grants.mcpServers.has(server) ||
        (grants.mcpTools.get(server)?.size ?? 0) > 0
    );
};

export const sessionNetAccess = (scope: SessionCapabilityScope): NetAccessLevel => {
    if (scope === null) return "write";
    return toStructuredGrants(scope).net;
};

export const sessionAllowsNet = (
    scope: SessionCapabilityScope,
    required: WorkspaceFileAccessLevel,
): boolean => {
    const level = sessionNetAccess(scope);
    return required === "read" ? level === "read" || level === "write" : level === "write";
};

const FILES_ONLY_ALLOWED_ACTIONS: ReadonlySet<string> = new Set([
    "workspace.list",
    "workspace.files.list",
    "workspace.files.read",
    "workspace.files.write",
    "workspace.files.move",
    "workspace.files.delete",
    "workspace.files.untrack",
]);

const FILES_ONLY_WRITE_ACTIONS: ReadonlySet<string> = new Set([
    "workspace.files.write",
    "workspace.files.move",
    "workspace.files.delete",
    "workspace.files.untrack",
]);

export const isAllowedFilesOnlyAcpAction = (kind: string): boolean =>
    FILES_ONLY_ALLOWED_ACTIONS.has(kind);

export const requiredWorkspaceCapabilityForFileAction = (kind: string): GrantedFileCapability | null => {
    if (!kind.startsWith("workspace.files.")) return null;
    if (!FILES_ONLY_ALLOWED_ACTIONS.has(kind)) return null;
    return FILES_ONLY_WRITE_ACTIONS.has(kind) ? "files:write" : "files:read";
};

export const globalFilesAccessCeiling = (
    capabilities: PrincipalCapabilities,
    projectRootConfinement: "unrestricted" | "confined" | "none",
): FileAccessLevel => {
    if (projectRootConfinement === "none") return "none";
    if (capabilities.acp || capabilities.fullAuthority || capabilities.acpWorkspaces.size > 0) return "write";
    let ceiling = capabilities.filesAll;
    for (const access of capabilities.filesByWorkspace.values()) {
        ceiling = maxAccess(ceiling, access);
    }
    return ceiling;
};

export const hasAnyWorkspaceFileGrant = (
    capabilities: PrincipalCapabilities,
    workspaceIds: readonly number[],
): boolean => {
    if (capabilities.acp || capabilities.fullAuthority) return true;
    if (capabilities.filesAll !== "none") return true;
    return workspaceIds.some(
        (id) =>
            capabilities.acpWorkspaces.has(id) ||
            capabilities.sessionAll ||
            capabilities.sessionWorkspaces.has(id) ||
            (capabilities.filesByWorkspace.get(id) ?? "none") !== "none",
    );
};
