// {§credential-authority} {§http-admission} {§session-capability-scope}
// Runtime-neutral principal and session capability semilattice shared by auth admission and VM dispatch.

import { isValidWorkspaceName } from "./WorkspaceName.ts";

export const NEUTRAL_IDENTITY_SCOPES = ["openid", "profile", "email", "offline_access"] as const;
export const HOST_EXEC_RUNTIMES = ["sh", "js", "python3"] as const;

export type HostExecRuntime = (typeof HOST_EXEC_RUNTIMES)[number];
export type FileAccessLevel = "none" | "read" | "write";
export type EntryAccessLevel = "none" | "read" | "write";
export type ScheduleAccessLevel = "none" | "read" | "write";
export type NetAccessLevel = "none" | "read" | "write";
export type WorkspaceFileAccessLevel = "read" | "write";
export type WorkspaceEntryAccessLevel = "read" | "write";
export type WorkspaceScheduleAccessLevel = "read" | "write";
export type GrantedFileCapability = "files:read" | "files:write";
export type GrantedEntryCapability = "entries:read" | "entries:write";
export type GrantedScheduleCapability = "schedule:read" | "schedule:write";
export type GrantedWorkspaceCapability =
    | "acp"
    | "session"
    | "actor"
    | GrantedFileCapability
    | GrantedEntryCapability
    | GrantedScheduleCapability;
export type WorkspaceScopeTarget =
    | number
    | { readonly id?: number | null; readonly name?: string | null };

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
    | { readonly kind: "acp-workspace-name"; readonly raw: string; readonly workspaceName: string }
    | { readonly kind: "session-all"; readonly raw: string }
    | { readonly kind: "session-workspace"; readonly raw: string; readonly workspaceId: number }
    | { readonly kind: "session-workspace-name"; readonly raw: string; readonly workspaceName: string }
    | { readonly kind: "actor-all"; readonly raw: string }
    | { readonly kind: "actor-workspace"; readonly raw: string; readonly workspaceId: number }
    | { readonly kind: "actor-workspace-name"; readonly raw: string; readonly workspaceName: string }
    | { readonly kind: "files-all"; readonly raw: string; readonly access: WorkspaceFileAccessLevel }
    | {
          readonly kind: "files-workspace";
          readonly raw: string;
          readonly access: WorkspaceFileAccessLevel;
          readonly workspaceId: number;
      }
    | {
          readonly kind: "files-workspace-name";
          readonly raw: string;
          readonly access: WorkspaceFileAccessLevel;
          readonly workspaceName: string;
      }
    | { readonly kind: "entries-all"; readonly raw: string; readonly access: WorkspaceEntryAccessLevel }
    | {
          readonly kind: "entries-workspace";
          readonly raw: string;
          readonly access: WorkspaceEntryAccessLevel;
          readonly workspaceId: number;
      }
    | {
          readonly kind: "entries-workspace-name";
          readonly raw: string;
          readonly access: WorkspaceEntryAccessLevel;
          readonly workspaceName: string;
      }
    | { readonly kind: "schedule-all"; readonly raw: string; readonly access: WorkspaceScheduleAccessLevel }
    | {
          readonly kind: "schedule-workspace";
          readonly raw: string;
          readonly access: WorkspaceScheduleAccessLevel;
          readonly workspaceId: number;
      }
    | {
          readonly kind: "schedule-workspace-name";
          readonly raw: string;
          readonly access: WorkspaceScheduleAccessLevel;
          readonly workspaceName: string;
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
    readonly acpWorkspaceNames: ReadonlySet<string>;
    readonly sessionAll: boolean;
    readonly sessionWorkspaces: ReadonlySet<number>;
    readonly sessionWorkspaceNames: ReadonlySet<string>;
    readonly actorAll: boolean;
    readonly actorWorkspaces: ReadonlySet<number>;
    readonly actorWorkspaceNames: ReadonlySet<string>;
    readonly filesAll: FileAccessLevel;
    readonly filesByWorkspace: ReadonlyMap<number, WorkspaceFileAccessLevel>;
    readonly filesByWorkspaceName: ReadonlyMap<string, WorkspaceFileAccessLevel>;
    readonly entriesAll: EntryAccessLevel;
    readonly entriesByWorkspace: ReadonlyMap<number, WorkspaceEntryAccessLevel>;
    readonly entriesByWorkspaceName: ReadonlyMap<string, WorkspaceEntryAccessLevel>;
    readonly scheduleAll: ScheduleAccessLevel;
    readonly scheduleByWorkspace: ReadonlyMap<number, WorkspaceScheduleAccessLevel>;
    readonly scheduleByWorkspaceName: ReadonlyMap<string, WorkspaceScheduleAccessLevel>;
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

export type PrincipalScopeAttenuationResult =
    | {
          readonly ok: true;
          readonly scopes: readonly string[];
          readonly capabilities: PrincipalCapabilities;
      }
    | {
          readonly ok: false;
          readonly reason: "malformed-capability-scope";
          readonly malformedScopes: readonly string[];
      }
    | {
          readonly ok: false;
          readonly reason: "capability-attenuation-exceeded";
          readonly exceededScopes: readonly string[];
      };

const CAPABILITY_NAMESPACES: ReadonlySet<string> = new Set([
    "acp",
    "session",
    "actor",
    "files",
    "entries",
    "schedule",
    "exec",
    "mcp",
    "net",
]);
const HOST_EXEC_RUNTIME_SET: ReadonlySet<string> = new Set(HOST_EXEC_RUNTIMES);
const POSITIVE_WORKSPACE_ID = /^[1-9]\d*$/u;
const NUMERIC_OR_SIGNED_DIGITS = /^[+-]?\d+$/u;
const MCP_SERVER_TOKEN = /^[a-z][a-z0-9_-]*$/u;
// RFC 6749 nqchar without `:` (`0x3a`) so `mcp:<server>:<tool>` and `<ns>:<workspaceName>` split unambiguously while allowing `/`, `.`, `-`, `_`.
const MCP_TOOL_TOKEN = /^[\x21\x23-\x39\x3b-\x5b\x5d-\x7e]{1,128}$/u;
const WORKSPACE_SCOPE_NAME_TOKEN = /^[\x21\x23-\x39\x3b-\x5b\x5d-\x7e]{1,128}$/u;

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

const parseWorkspaceQualifier = (
    segment: string | undefined,
):
    | { readonly kind: "id"; readonly workspaceId: number }
    | { readonly kind: "name"; readonly workspaceName: string }
    | null => {
    if (segment === undefined || segment.length === 0) return null;
    const workspaceId = parsePositiveWorkspaceId(segment);
    if (workspaceId !== null) {
        return { kind: "id", workspaceId };
    }
    if (NUMERIC_OR_SIGNED_DIGITS.test(segment)) {
        return null;
    }
    if (
        segment.trim() !== segment ||
        !WORKSPACE_SCOPE_NAME_TOKEN.test(segment) ||
        segment.startsWith("/") ||
        segment.endsWith("/") ||
        segment.includes("//") ||
        !isValidWorkspaceName(segment)
    ) {
        return null;
    }
    return { kind: "name", workspaceName: segment };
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
            const ws = parseWorkspaceQualifier(segments[1]);
            if (ws?.kind === "id") return { kind: "acp-workspace", raw, workspaceId: ws.workspaceId };
            if (ws?.kind === "name") return { kind: "acp-workspace-name", raw, workspaceName: ws.workspaceName };
        }
        return { kind: "malformed", raw };
    }
    if (head === "session") {
        if (segments.length === 1) return { kind: "session-all", raw };
        if (segments.length === 2) {
            const ws = parseWorkspaceQualifier(segments[1]);
            if (ws?.kind === "id") return { kind: "session-workspace", raw, workspaceId: ws.workspaceId };
            if (ws?.kind === "name") return { kind: "session-workspace-name", raw, workspaceName: ws.workspaceName };
        }
        return { kind: "malformed", raw };
    }
    if (head === "actor") {
        if (segments.length === 1) return { kind: "actor-all", raw };
        if (segments.length === 2) {
            const ws = parseWorkspaceQualifier(segments[1]);
            if (ws?.kind === "id") return { kind: "actor-workspace", raw, workspaceId: ws.workspaceId };
            if (ws?.kind === "name") return { kind: "actor-workspace-name", raw, workspaceName: ws.workspaceName };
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
            const ws = parseWorkspaceQualifier(segments[2]);
            if (ws?.kind === "id") {
                return { kind: "files-workspace", raw, access, workspaceId: ws.workspaceId };
            }
            if (ws?.kind === "name") {
                return { kind: "files-workspace-name", raw, access, workspaceName: ws.workspaceName };
            }
        }
        return { kind: "malformed", raw };
    }
    if (head === "entries") {
        const access = segments[1];
        if (access !== "read" && access !== "write") {
            return { kind: "malformed", raw };
        }
        if (segments.length === 2) {
            return { kind: "entries-all", raw, access };
        }
        if (segments.length === 3) {
            const ws = parseWorkspaceQualifier(segments[2]);
            if (ws?.kind === "id") {
                return { kind: "entries-workspace", raw, access, workspaceId: ws.workspaceId };
            }
            if (ws?.kind === "name") {
                return { kind: "entries-workspace-name", raw, access, workspaceName: ws.workspaceName };
            }
        }
        return { kind: "malformed", raw };
    }
    if (head === "schedule") {
        const access = segments[1];
        if (access !== "read" && access !== "write") {
            return { kind: "malformed", raw };
        }
        if (segments.length === 2) {
            return { kind: "schedule-all", raw, access };
        }
        if (segments.length === 3) {
            const ws = parseWorkspaceQualifier(segments[2]);
            if (ws?.kind === "id") {
                return { kind: "schedule-workspace", raw, access, workspaceId: ws.workspaceId };
            }
            if (ws?.kind === "name") {
                return { kind: "schedule-workspace-name", raw, access, workspaceName: ws.workspaceName };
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
    const acpWorkspaceNames = new Set<string>();
    let sessionAll = false;
    const sessionWorkspaces = new Set<number>();
    const sessionWorkspaceNames = new Set<string>();
    let actorAll = false;
    const actorWorkspaces = new Set<number>();
    const actorWorkspaceNames = new Set<string>();
    let filesAll: FileAccessLevel = "none";
    const filesByWorkspace = new Map<number, WorkspaceFileAccessLevel>();
    const filesByWorkspaceName = new Map<string, WorkspaceFileAccessLevel>();
    let entriesAll: EntryAccessLevel = "none";
    const entriesByWorkspace = new Map<number, WorkspaceEntryAccessLevel>();
    const entriesByWorkspaceName = new Map<string, WorkspaceEntryAccessLevel>();
    let scheduleAll: ScheduleAccessLevel = "none";
    const scheduleByWorkspace = new Map<number, WorkspaceScheduleAccessLevel>();
    const scheduleByWorkspaceName = new Map<string, WorkspaceScheduleAccessLevel>();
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
                case "acp-workspace-name":
                    hasRecognizedCapability = true;
                    acpWorkspaceNames.add(parsed.workspaceName);
                    break;
                case "session-all":
                    hasRecognizedCapability = true;
                    sessionAll = true;
                    break;
                case "session-workspace":
                    hasRecognizedCapability = true;
                    sessionWorkspaces.add(parsed.workspaceId);
                    break;
                case "session-workspace-name":
                    hasRecognizedCapability = true;
                    sessionWorkspaceNames.add(parsed.workspaceName);
                    break;
                case "actor-all":
                    hasRecognizedCapability = true;
                    actorAll = true;
                    break;
                case "actor-workspace":
                    hasRecognizedCapability = true;
                    actorWorkspaces.add(parsed.workspaceId);
                    break;
                case "actor-workspace-name":
                    hasRecognizedCapability = true;
                    actorWorkspaceNames.add(parsed.workspaceName);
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
                case "files-workspace-name":
                    hasRecognizedCapability = true;
                    filesByWorkspaceName.set(
                        parsed.workspaceName,
                        maxWorkspaceAccess(filesByWorkspaceName.get(parsed.workspaceName), parsed.access),
                    );
                    break;
                case "entries-all":
                    hasRecognizedCapability = true;
                    entriesAll = maxAccess(entriesAll, parsed.access);
                    break;
                case "entries-workspace":
                    hasRecognizedCapability = true;
                    entriesByWorkspace.set(
                        parsed.workspaceId,
                        maxWorkspaceAccess(entriesByWorkspace.get(parsed.workspaceId), parsed.access),
                    );
                    break;
                case "entries-workspace-name":
                    hasRecognizedCapability = true;
                    entriesByWorkspaceName.set(
                        parsed.workspaceName,
                        maxWorkspaceAccess(entriesByWorkspaceName.get(parsed.workspaceName), parsed.access),
                    );
                    break;
                case "schedule-all":
                    hasRecognizedCapability = true;
                    scheduleAll = maxAccess(scheduleAll, parsed.access);
                    break;
                case "schedule-workspace":
                    hasRecognizedCapability = true;
                    scheduleByWorkspace.set(
                        parsed.workspaceId,
                        maxWorkspaceAccess(scheduleByWorkspace.get(parsed.workspaceId), parsed.access),
                    );
                    break;
                case "schedule-workspace-name":
                    hasRecognizedCapability = true;
                    scheduleByWorkspaceName.set(
                        parsed.workspaceName,
                        maxWorkspaceAccess(scheduleByWorkspaceName.get(parsed.workspaceName), parsed.access),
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
                acpWorkspaceNames: new Set(),
                sessionAll: true,
                sessionWorkspaces: new Set(),
                sessionWorkspaceNames: new Set(),
                actorAll: false,
                actorWorkspaces: new Set(),
                actorWorkspaceNames: new Set(),
                filesAll: "write",
                filesByWorkspace: new Map(),
                filesByWorkspaceName: new Map(),
                entriesAll: "none",
                entriesByWorkspace: new Map(),
                entriesByWorkspaceName: new Map(),
                scheduleAll: "write",
                scheduleByWorkspace: new Map(),
                scheduleByWorkspaceName: new Map(),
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
                acpWorkspaceNames,
                sessionAll: true,
                sessionWorkspaces,
                sessionWorkspaceNames,
                actorAll,
                actorWorkspaces,
                actorWorkspaceNames,
                filesAll: "write",
                filesByWorkspace,
                filesByWorkspaceName,
                entriesAll: "none",
                entriesByWorkspace,
                entriesByWorkspaceName,
                scheduleAll: "write",
                scheduleByWorkspace,
                scheduleByWorkspaceName,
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
            acpWorkspaceNames,
            sessionAll,
            sessionWorkspaces,
            sessionWorkspaceNames,
            actorAll,
            actorWorkspaces,
            actorWorkspaceNames,
            filesAll,
            filesByWorkspace,
            filesByWorkspaceName,
            entriesAll,
            entriesByWorkspace,
            entriesByWorkspaceName,
            scheduleAll,
            scheduleByWorkspace,
            scheduleByWorkspaceName,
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

interface NormalizedWorkspaceTarget {
    readonly id: number | null;
    readonly name: string | null;
}

const normalizeWorkspaceTarget = (
    workspace: WorkspaceScopeTarget,
    workspaceName?: string | null,
): NormalizedWorkspaceTarget => {
    if (typeof workspace === "number") {
        return {
            id: Number.isSafeInteger(workspace) && workspace >= 1 ? workspace : null,
            name: typeof workspaceName === "string" && workspaceName.length > 0 ? workspaceName : null,
        };
    }
    const rawId = workspace.id;
    const rawName = workspaceName ?? workspace.name;
    return {
        id: typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId >= 1 ? rawId : null,
        name: typeof rawName === "string" && rawName.length > 0 ? rawName : null,
    };
};

export const resolvePrincipalWorkspaceNames = (
    capabilities: PrincipalCapabilities,
    workspaces: ReadonlyArray<{ readonly id: number; readonly name: string }>,
): PrincipalCapabilities => {
    if (
        workspaces.length === 0 ||
        (capabilities.acpWorkspaceNames.size === 0 &&
            capabilities.sessionWorkspaceNames.size === 0 &&
            capabilities.actorWorkspaceNames.size === 0 &&
            capabilities.filesByWorkspaceName.size === 0 &&
            capabilities.entriesByWorkspaceName.size === 0 &&
            capabilities.scheduleByWorkspaceName.size === 0)
    ) {
        return capabilities;
    }

    const acpWorkspaces = new Set<number>(capabilities.acpWorkspaces);
    const sessionWorkspaces = new Set<number>(capabilities.sessionWorkspaces);
    const actorWorkspaces = new Set<number>(capabilities.actorWorkspaces);
    const filesByWorkspace = new Map<number, WorkspaceFileAccessLevel>(capabilities.filesByWorkspace);
    const entriesByWorkspace = new Map<number, WorkspaceEntryAccessLevel>(capabilities.entriesByWorkspace);
    const scheduleByWorkspace = new Map<number, WorkspaceScheduleAccessLevel>(capabilities.scheduleByWorkspace);

    for (const ws of workspaces) {
        if (!Number.isSafeInteger(ws.id) || ws.id < 1 || typeof ws.name !== "string" || ws.name.length === 0) {
            continue;
        }
        if (capabilities.acpWorkspaceNames.has(ws.name)) {
            acpWorkspaces.add(ws.id);
        }
        if (capabilities.sessionWorkspaceNames.has(ws.name)) {
            sessionWorkspaces.add(ws.id);
        }
        if (capabilities.actorWorkspaceNames.has(ws.name)) {
            actorWorkspaces.add(ws.id);
        }
        const namedAccess = capabilities.filesByWorkspaceName.get(ws.name);
        if (namedAccess !== undefined) {
            filesByWorkspace.set(ws.id, maxWorkspaceAccess(filesByWorkspace.get(ws.id), namedAccess));
        }
        const namedEntryAccess = capabilities.entriesByWorkspaceName.get(ws.name);
        if (namedEntryAccess !== undefined) {
            entriesByWorkspace.set(ws.id, maxWorkspaceAccess(entriesByWorkspace.get(ws.id), namedEntryAccess));
        }
        const namedScheduleAccess = capabilities.scheduleByWorkspaceName.get(ws.name);
        if (namedScheduleAccess !== undefined) {
            scheduleByWorkspace.set(ws.id, maxWorkspaceAccess(scheduleByWorkspace.get(ws.id), namedScheduleAccess));
        }
    }

    return {
        ...capabilities,
        acpWorkspaces,
        sessionWorkspaces,
        actorWorkspaces,
        filesByWorkspace,
        entriesByWorkspace,
        scheduleByWorkspace,
    };
};

export const isWorkspaceFullAuthority = (
    capabilities: PrincipalCapabilities,
    workspace: WorkspaceScopeTarget,
    workspaceName?: string | null,
): boolean => {
    if (capabilities.acp || capabilities.fullAuthority) return true;
    const target = normalizeWorkspaceTarget(workspace, workspaceName);
    if (target.id !== null && capabilities.acpWorkspaces.has(target.id)) return true;
    if (target.name !== null && capabilities.acpWorkspaceNames.has(target.name)) return true;
    return false;
};

export const hasAnySessionAccess = (capabilities: PrincipalCapabilities): boolean =>
    capabilities.acp ||
    capabilities.fullAuthority ||
    capabilities.acpWorkspaces.size > 0 ||
    capabilities.acpWorkspaceNames.size > 0 ||
    capabilities.sessionAll ||
    capabilities.sessionWorkspaces.size > 0 ||
    capabilities.sessionWorkspaceNames.size > 0;

export const hasWorkspaceSessionAccess = (
    capabilities: PrincipalCapabilities,
    workspace: WorkspaceScopeTarget,
    workspaceName?: string | null,
): boolean => {
    if (isWorkspaceFullAuthority(capabilities, workspace, workspaceName) || capabilities.sessionAll) {
        return true;
    }
    const target = normalizeWorkspaceTarget(workspace, workspaceName);
    if (target.id !== null && capabilities.sessionWorkspaces.has(target.id)) return true;
    if (target.name !== null && capabilities.sessionWorkspaceNames.has(target.name)) return true;
    return false;
};

export const hasAnyActorAccess = (capabilities: PrincipalCapabilities): boolean =>
    capabilities.actorAll ||
    capabilities.actorWorkspaces.size > 0 ||
    capabilities.actorWorkspaceNames.size > 0;

const matchesDirectWorkspaceActorGrant = (
    capabilities: PrincipalCapabilities,
    target: NormalizedWorkspaceTarget,
): boolean =>
    capabilities.actorAll ||
    (target.id !== null && capabilities.actorWorkspaces.has(target.id)) ||
    (target.name !== null && capabilities.actorWorkspaceNames.has(target.name));

export const hasWorkspaceParticipantAccess = (
    capabilities: PrincipalCapabilities,
    workspace: WorkspaceScopeTarget,
    workspaceName?: string | null,
): boolean => {
    if (hasWorkspaceSessionAccess(capabilities, workspace, workspaceName)) return true;
    const target = normalizeWorkspaceTarget(workspace, workspaceName);
    return matchesDirectWorkspaceActorGrant(capabilities, target);
};

export const isWorkspaceActorOnlyPrincipal = (
    capabilities: PrincipalCapabilities,
    workspace: WorkspaceScopeTarget,
    workspaceName?: string | null,
): boolean => {
    if (isWorkspaceFullAuthority(capabilities, workspace, workspaceName)) return false;
    if (hasWorkspaceSessionAccess(capabilities, workspace, workspaceName)) return false;
    const target = normalizeWorkspaceTarget(workspace, workspaceName);
    return matchesDirectWorkspaceActorGrant(capabilities, target);
};

export const effectiveWorkspaceFileAccess = (
    capabilities: PrincipalCapabilities,
    workspace: WorkspaceScopeTarget,
    workspaceName?: string | null,
): FileAccessLevel => {
    if (isWorkspaceFullAuthority(capabilities, workspace, workspaceName)) return "write";
    const target = normalizeWorkspaceTarget(workspace, workspaceName);
    let level: FileAccessLevel = capabilities.filesAll;
    if (target.id !== null) {
        level = maxAccess(level, capabilities.filesByWorkspace.get(target.id) ?? "none");
    }
    if (target.name !== null) {
        level = maxAccess(level, capabilities.filesByWorkspaceName.get(target.name) ?? "none");
    }
    return level;
};

export const effectiveWorkspaceEntryAccess = (
    capabilities: PrincipalCapabilities,
    workspace: WorkspaceScopeTarget,
    workspaceName?: string | null,
): EntryAccessLevel => {
    if (isWorkspaceFullAuthority(capabilities, workspace, workspaceName)) return "write";
    const target = normalizeWorkspaceTarget(workspace, workspaceName);
    let level: EntryAccessLevel = maxAccess(
        effectiveWorkspaceFileAccess(capabilities, workspace, workspaceName),
        capabilities.entriesAll,
    );
    if (target.id !== null) {
        level = maxAccess(level, capabilities.entriesByWorkspace.get(target.id) ?? "none");
    }
    if (target.name !== null) {
        level = maxAccess(level, capabilities.entriesByWorkspaceName.get(target.name) ?? "none");
    }
    return level;
};

export const effectiveWorkspaceScheduleAccess = (
    capabilities: PrincipalCapabilities,
    workspace: WorkspaceScopeTarget,
    workspaceName?: string | null,
): ScheduleAccessLevel => {
    if (isWorkspaceFullAuthority(capabilities, workspace, workspaceName)) return "write";
    const target = normalizeWorkspaceTarget(workspace, workspaceName);
    let level: ScheduleAccessLevel = capabilities.scheduleAll;
    if (target.id !== null) {
        level = maxAccess(level, capabilities.scheduleByWorkspace.get(target.id) ?? "none");
    }
    if (target.name !== null) {
        level = maxAccess(level, capabilities.scheduleByWorkspaceName.get(target.name) ?? "none");
    }
    return level;
};

export const satisfiesCapabilityScope = (
    capabilities: PrincipalCapabilities,
    requiredScope: string,
    workspaces?: ReadonlyArray<{ readonly id: number; readonly name: string }>,
): boolean => {
    const resolved = workspaces !== undefined ? resolvePrincipalWorkspaceNames(capabilities, workspaces) : capabilities;
    const targetById = (workspaceId: number): WorkspaceScopeTarget => {
        const matched = workspaces?.find((w) => w.id === workspaceId);
        return matched !== undefined ? { id: workspaceId, name: matched.name } : workspaceId;
    };
    const targetByName = (workspaceName: string): WorkspaceScopeTarget => {
        const matched = workspaces?.find((w) => w.name === workspaceName);
        return matched !== undefined ? { id: matched.id, name: workspaceName } : { name: workspaceName };
    };
    const parsed = parseCapabilityScope(requiredScope);
    switch (parsed.kind) {
        case "acp":
            return resolved.acp || resolved.fullAuthority;
        case "acp-workspace":
            return isWorkspaceFullAuthority(resolved, targetById(parsed.workspaceId));
        case "acp-workspace-name":
            return isWorkspaceFullAuthority(resolved, targetByName(parsed.workspaceName));
        case "session-all":
            return resolved.acp || resolved.fullAuthority || resolved.sessionAll;
        case "session-workspace":
            return hasWorkspaceSessionAccess(resolved, targetById(parsed.workspaceId));
        case "session-workspace-name":
            return hasWorkspaceSessionAccess(resolved, targetByName(parsed.workspaceName));
        case "actor-all":
            return resolved.acp || resolved.fullAuthority || resolved.sessionAll || resolved.actorAll;
        case "actor-workspace":
            return hasWorkspaceParticipantAccess(resolved, targetById(parsed.workspaceId));
        case "actor-workspace-name":
            return hasWorkspaceParticipantAccess(resolved, targetByName(parsed.workspaceName));
        case "files-all":
            if (resolved.acp || resolved.fullAuthority) return true;
            return parsed.access === "read"
                ? resolved.filesAll === "read" || resolved.filesAll === "write"
                : resolved.filesAll === "write";
        case "files-workspace": {
            const level = effectiveWorkspaceFileAccess(resolved, targetById(parsed.workspaceId));
            return parsed.access === "read"
                ? level === "read" || level === "write"
                : level === "write";
        }
        case "files-workspace-name": {
            const level = effectiveWorkspaceFileAccess(resolved, targetByName(parsed.workspaceName));
            return parsed.access === "read"
                ? level === "read" || level === "write"
                : level === "write";
        }
        case "entries-all": {
            if (resolved.acp || resolved.fullAuthority) return true;
            const level = maxAccess(resolved.filesAll, resolved.entriesAll);
            return parsed.access === "read"
                ? level === "read" || level === "write"
                : level === "write";
        }
        case "entries-workspace": {
            const level = effectiveWorkspaceEntryAccess(resolved, targetById(parsed.workspaceId));
            return parsed.access === "read"
                ? level === "read" || level === "write"
                : level === "write";
        }
        case "entries-workspace-name": {
            const level = effectiveWorkspaceEntryAccess(resolved, targetByName(parsed.workspaceName));
            return parsed.access === "read"
                ? level === "read" || level === "write"
                : level === "write";
        }
        case "schedule-all":
            if (resolved.acp || resolved.fullAuthority) return true;
            return parsed.access === "read"
                ? resolved.scheduleAll === "read" || resolved.scheduleAll === "write"
                : resolved.scheduleAll === "write";
        case "schedule-workspace": {
            const level = effectiveWorkspaceScheduleAccess(resolved, targetById(parsed.workspaceId));
            return parsed.access === "read"
                ? level === "read" || level === "write"
                : level === "write";
        }
        case "schedule-workspace-name": {
            const level = effectiveWorkspaceScheduleAccess(resolved, targetByName(parsed.workspaceName));
            return parsed.access === "read"
                ? level === "read" || level === "write"
                : level === "write";
        }
        case "exec-all":
            return resolved.acp || resolved.fullAuthority || resolved.execAll;
        case "exec-runtime":
            return (
                resolved.acp ||
                resolved.fullAuthority ||
                resolved.execAll ||
                resolved.execRuntimes.has(parsed.runtime)
            );
        case "mcp-all":
            return resolved.acp || resolved.fullAuthority || resolved.mcpAll;
        case "mcp-server":
            return (
                resolved.acp ||
                resolved.fullAuthority ||
                resolved.mcpAll ||
                resolved.mcpServers.has(parsed.server)
            );
        case "mcp-tool":
            return (
                resolved.acp ||
                resolved.fullAuthority ||
                resolved.mcpAll ||
                resolved.mcpServers.has(parsed.server) ||
                resolved.mcpToolsByServer.get(parsed.server)?.has(parsed.tool) === true
            );
        case "net":
            if (resolved.acp || resolved.fullAuthority) return true;
            return parsed.access === "read"
                ? resolved.netAccess === "read" || resolved.netAccess === "write"
                : resolved.netAccess === "write";
        case "neutral":
        case "malformed":
            return false;
    }
};

export const satisfiesAnyCapabilityScope = (
    capabilities: PrincipalCapabilities,
    requiredScopes: readonly string[],
    workspaces?: ReadonlyArray<{ readonly id: number; readonly name: string }>,
): boolean => requiredScopes.some((scope) => satisfiesCapabilityScope(capabilities, scope, workspaces));

export const listGrantedWorkspaceFileCapabilities = (
    capabilities: PrincipalCapabilities,
    workspace: WorkspaceScopeTarget,
    workspaceName?: string | null,
): readonly GrantedFileCapability[] => {
    const level = effectiveWorkspaceFileAccess(capabilities, workspace, workspaceName);
    if (level === "write") return ["files:read", "files:write"];
    if (level === "read") return ["files:read"];
    return [];
};

export const listGrantedWorkspaceEntryCapabilities = (
    capabilities: PrincipalCapabilities,
    workspace: WorkspaceScopeTarget,
    workspaceName?: string | null,
): readonly GrantedEntryCapability[] => {
    const level = effectiveWorkspaceEntryAccess(capabilities, workspace, workspaceName);
    if (level === "write") return ["entries:read", "entries:write"];
    if (level === "read") return ["entries:read"];
    return [];
};

export const listGrantedWorkspaceScheduleCapabilities = (
    capabilities: PrincipalCapabilities,
    workspace: WorkspaceScopeTarget,
    workspaceName?: string | null,
): readonly GrantedScheduleCapability[] => {
    const level = effectiveWorkspaceScheduleAccess(capabilities, workspace, workspaceName);
    if (level === "write") return ["schedule:read", "schedule:write"];
    if (level === "read") return ["schedule:read"];
    return [];
};

export const listGrantedWorkspaceCapabilities = (
    capabilities: PrincipalCapabilities,
    workspace: WorkspaceScopeTarget,
    options: {
        readonly workspaceName?: string | null;
        readonly fileAccess?: FileAccessLevel;
        readonly entryAccess?: EntryAccessLevel;
    } = {},
): readonly GrantedWorkspaceCapability[] => {
    const { workspaceName, fileAccess, entryAccess } = options;
    const out: GrantedWorkspaceCapability[] = [];
    if (isWorkspaceFullAuthority(capabilities, workspace, workspaceName)) {
        out.push("acp");
    }
    if (hasWorkspaceSessionAccess(capabilities, workspace, workspaceName)) {
        out.push("session");
    }
    if (hasWorkspaceParticipantAccess(capabilities, workspace, workspaceName)) {
        out.push("actor");
    }
    const effectiveFiles = fileAccess ?? effectiveWorkspaceFileAccess(capabilities, workspace, workspaceName);
    if (effectiveFiles === "read" || effectiveFiles === "write") {
        out.push("files:read");
    }
    if (effectiveFiles === "write") {
        out.push("files:write");
    }
    const effectiveEntries = entryAccess ?? maxAccess(
        effectiveFiles,
        maxAccess(
            capabilities.entriesAll,
            (() => {
                const target = normalizeWorkspaceTarget(workspace, workspaceName);
                let lvl: EntryAccessLevel = "none";
                if (target.id !== null) lvl = maxAccess(lvl, capabilities.entriesByWorkspace.get(target.id) ?? "none");
                if (target.name !== null) lvl = maxAccess(lvl, capabilities.entriesByWorkspaceName.get(target.name) ?? "none");
                return lvl;
            })(),
        ),
    );
    if (effectiveFiles === "none") {
        if (effectiveEntries === "read" || effectiveEntries === "write") {
            out.push("entries:read");
        }
        if (effectiveEntries === "write") {
            out.push("entries:write");
        }
    } else if (effectiveFiles === "read" && effectiveEntries === "write") {
        out.push("entries:write");
    }
    const effectiveSchedule = effectiveWorkspaceScheduleAccess(capabilities, workspace, workspaceName);
    if (effectiveSchedule === "read" || effectiveSchedule === "write") {
        out.push("schedule:read");
    }
    if (effectiveSchedule === "write") {
        out.push("schedule:write");
    }
    return out;
};

/**
 * {§credential-authority} {§http-admission} {§session-capability-scope} Validate a request-supplied
 * capability attenuation mask (`Plurnk-Assume-Scope` or `?assume_scope=`) and assert that every
 * requested capability token is satisfied by `verifiedCapabilities` (`Assumed ⊑ Verified`).
 * Rejects empty, neutral-only, or malformed tokens fail-closed so attenuation can only narrow authority.
 */
export const attenuatePrincipalScopes = (
    verifiedCapabilities: PrincipalCapabilities,
    rawAssumed: string | readonly string[],
    workspaces?: ReadonlyArray<{ readonly id: number; readonly name: string }>,
): PrincipalScopeAttenuationResult => {
    const tokens = (typeof rawAssumed === "string" ? [rawAssumed] : rawAssumed)
        .flatMap((part) => (typeof part === "string" ? part.split(/[\s,]+/u) : [String(part)]))
        .map((token) => token.trim())
        .filter((token) => token.length > 0);
    if (tokens.length === 0) {
        return { ok: false, reason: "malformed-capability-scope", malformedScopes: [] };
    }
    const malformedScopes: string[] = [];
    const deduped: string[] = [];
    for (const token of tokens) {
        const parsed = parseCapabilityScope(token);
        if (parsed.kind === "malformed" || parsed.kind === "neutral") {
            malformedScopes.push(token);
            continue;
        }
        if (!deduped.includes(token)) {
            deduped.push(token);
        }
    }
    if (malformedScopes.length > 0) {
        return { ok: false, reason: "malformed-capability-scope", malformedScopes };
    }
    const exceededScopes = deduped.filter(
        (token) => !satisfiesCapabilityScope(verifiedCapabilities, token, workspaces),
    );
    if (exceededScopes.length > 0) {
        return { ok: false, reason: "capability-attenuation-exceeded", exceededScopes };
    }
    const evaluated = evaluatePrincipalCapabilities(deduped, { scopesSupported: ["acp"] });
    if (!evaluated.ok) {
        return {
            ok: false,
            reason: "malformed-capability-scope",
            malformedScopes: evaluated.reason === "malformed-capability-scope" ? evaluated.malformedScopes : deduped,
        };
    }
    return {
        ok: true,
        scopes: deduped,
        capabilities: evaluated.capabilities,
    };
};

interface StructuredSessionGrants {
    files: FileAccessLevel;
    entries: EntryAccessLevel;
    schedule: ScheduleAccessLevel;
    execAll: boolean;
    readonly execRuntimes: Set<HostExecRuntime>;
    mcpAll: boolean;
    readonly mcpServers: Set<string>;
    readonly mcpTools: Map<string, Set<string>>;
    net: NetAccessLevel;
}

const emptyStructuredGrants = (): StructuredSessionGrants => ({
    files: "none",
    entries: "none",
    schedule: "none",
    execAll: false,
    execRuntimes: new Set(),
    mcpAll: false,
    mcpServers: new Set(),
    mcpTools: new Map(),
    net: "none",
});

const emitCanonicalGrantTokens = (grants: StructuredSessionGrants): readonly string[] => {
    const out: string[] = [];
    const effectiveEntries = maxAccess(grants.entries, grants.files);
    if (grants.files === "write") {
        out.push("files:write");
    } else {
        if (grants.files === "read") out.push("files:read");
        if (effectiveEntries === "write") out.push("entries:write");
        else if (effectiveEntries === "read" && grants.files === "none") out.push("entries:read");
    }

    if (grants.schedule === "write") out.push("schedule:write");
    else if (grants.schedule === "read") out.push("schedule:read");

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
                grants.entries = maxAccess(grants.entries, parsed.access);
                break;
            case "entries-all":
                grants.entries = maxAccess(grants.entries, parsed.access);
                break;
            case "schedule-all":
                grants.schedule = maxAccess(grants.schedule, parsed.access);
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
            case "acp-workspace-name":
            case "session-workspace":
            case "session-workspace-name":
            case "actor-all":
            case "actor-workspace":
            case "actor-workspace-name":
            case "files-workspace":
            case "files-workspace-name":
            case "entries-workspace":
            case "entries-workspace-name":
            case "schedule-workspace":
            case "schedule-workspace-name":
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
                grants.entries = maxAccess(grants.entries, parsed.access);
                break;
            case "entries-all":
                grants.entries = maxAccess(grants.entries, parsed.access);
                break;
            case "schedule-all":
                grants.schedule = maxAccess(grants.schedule, parsed.access);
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
    out.entries = minAccess(maxAccess(ga.entries, ga.files), maxAccess(gb.entries, gb.files));
    out.schedule = minAccess(ga.schedule, gb.schedule);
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
    workspace: WorkspaceScopeTarget,
    workspaceName?: string | null,
): { readonly allowed: true; readonly scope: SessionCapabilityScope } | { readonly allowed: false } => {
    if (!hasWorkspaceSessionAccess(capabilities, workspace, workspaceName)) {
        return { allowed: false };
    }
    if (isWorkspaceFullAuthority(capabilities, workspace, workspaceName)) {
        return { allowed: true, scope: null };
    }
    const grants = emptyStructuredGrants();
    grants.files = effectiveWorkspaceFileAccess(capabilities, workspace, workspaceName);
    grants.entries = effectiveWorkspaceEntryAccess(capabilities, workspace, workspaceName);
    grants.schedule = effectiveWorkspaceScheduleAccess(capabilities, workspace, workspaceName);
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

export const sessionEntryAccess = (scope: SessionCapabilityScope): EntryAccessLevel => {
    if (scope === null) return "write";
    const grants = toStructuredGrants(scope);
    return maxAccess(grants.files, grants.entries);
};

export const sessionAllowsEntries = (
    scope: SessionCapabilityScope,
    required: WorkspaceEntryAccessLevel,
): boolean => {
    const level = sessionEntryAccess(scope);
    return required === "read" ? level === "read" || level === "write" : level === "write";
};

export const sessionScheduleAccess = (scope: SessionCapabilityScope): ScheduleAccessLevel => {
    if (scope === null) return "write";
    return toStructuredGrants(scope).schedule;
};

export const sessionAllowsSchedule = (
    scope: SessionCapabilityScope,
    required: WorkspaceScheduleAccessLevel,
): boolean => {
    const level = sessionScheduleAccess(scope);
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
]);

const FILES_ONLY_WRITE_ACTIONS: ReadonlySet<string> = new Set([
    "workspace.files.write",
    "workspace.files.move",
    "workspace.files.delete",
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
    if (
        capabilities.acp ||
        capabilities.fullAuthority ||
        capabilities.acpWorkspaces.size > 0 ||
        capabilities.acpWorkspaceNames.size > 0
    ) {
        return "write";
    }
    let ceiling = capabilities.filesAll;
    for (const access of capabilities.filesByWorkspace.values()) {
        ceiling = maxAccess(ceiling, access);
    }
    for (const access of capabilities.filesByWorkspaceName.values()) {
        ceiling = maxAccess(ceiling, access);
    }
    return ceiling;
};

export const globalScheduleAccessCeiling = (
    capabilities: PrincipalCapabilities,
): ScheduleAccessLevel => {
    if (
        capabilities.acp ||
        capabilities.fullAuthority ||
        capabilities.acpWorkspaces.size > 0 ||
        capabilities.acpWorkspaceNames.size > 0
    ) {
        return "write";
    }
    let ceiling = capabilities.scheduleAll;
    for (const access of capabilities.scheduleByWorkspace.values()) {
        ceiling = maxAccess(ceiling, access);
    }
    for (const access of capabilities.scheduleByWorkspaceName.values()) {
        ceiling = maxAccess(ceiling, access);
    }
    return ceiling;
};

export const hasAnyWorkspaceFileGrant = (
    capabilities: PrincipalCapabilities,
    workspaces: ReadonlyArray<number | { readonly id: number; readonly name?: string | null }>,
): boolean => {
    if (capabilities.acp || capabilities.fullAuthority) return true;
    if (capabilities.filesAll !== "none") return true;
    return workspaces.some(
        (ws) =>
            hasWorkspaceSessionAccess(capabilities, ws) ||
            effectiveWorkspaceFileAccess(capabilities, ws) !== "none",
    );
};

export const globalEntriesAccessCeiling = (
    capabilities: PrincipalCapabilities,
): EntryAccessLevel => {
    if (
        capabilities.acp ||
        capabilities.fullAuthority ||
        capabilities.acpWorkspaces.size > 0 ||
        capabilities.acpWorkspaceNames.size > 0
    ) {
        return "write";
    }
    let ceiling: EntryAccessLevel = maxAccess(capabilities.filesAll, capabilities.entriesAll);
    for (const access of capabilities.filesByWorkspace.values()) {
        ceiling = maxAccess(ceiling, access);
    }
    for (const access of capabilities.filesByWorkspaceName.values()) {
        ceiling = maxAccess(ceiling, access);
    }
    for (const access of capabilities.entriesByWorkspace.values()) {
        ceiling = maxAccess(ceiling, access);
    }
    for (const access of capabilities.entriesByWorkspaceName.values()) {
        ceiling = maxAccess(ceiling, access);
    }
    return ceiling;
};

export const hasAnyWorkspaceEntryGrant = (
    capabilities: PrincipalCapabilities,
    workspaces: ReadonlyArray<number | { readonly id: number; readonly name?: string | null }>,
): boolean => {
    if (capabilities.acp || capabilities.fullAuthority) return true;
    if (capabilities.filesAll !== "none" || capabilities.entriesAll !== "none") return true;
    return workspaces.some(
        (ws) =>
            hasWorkspaceSessionAccess(capabilities, ws) ||
            effectiveWorkspaceEntryAccess(capabilities, ws) !== "none",
    );
};

/**
 * {§session-capability-scope} {§workspace-files} True when a workspace-relative (or local) path
 * targets a control-plane or repository-execution surface (`.agents/**`, `.git/**`, `AGENTS.md`,
 * `AGENTS.local.md`, matched ASCII case-insensitively to prevent APFS/NTFS case-folding bypasses)
 * whose mutation requires unattenuated workspace steward authority (`acp`).
 */
export const isProtectedControlPlaneFilePath = (rawPath: string): boolean => {
    const normalized = rawPath.replaceAll("\\", "/").trim();
    if (normalized.length === 0) return false;
    const segments = normalized
        .split("/")
        .filter((seg) => seg.length > 0 && seg !== ".");
    if (segments.length === 0) return false;
    for (const seg of segments) {
        const lower = seg.toLowerCase();
        if (lower === ".agents" || lower === ".git") {
            return true;
        }
    }
    const base = segments.at(-1)?.toLowerCase() ?? "";
    return base === "agents.md" || base === "agents.local.md";
};
