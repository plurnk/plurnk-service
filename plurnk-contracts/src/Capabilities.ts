// {§credential-authority} {§http-admission}
// Runtime-neutral principal capability grammar, scope parsing, and evaluation shared by auth admission and daemon enforcement.

export const NEUTRAL_IDENTITY_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

export type FileAccessLevel = "none" | "read" | "write";
export type WorkspaceFileAccessLevel = "read" | "write";
export type GrantedFileCapability = "files:read" | "files:write";

export type ParsedCapabilityScope =
    | { readonly kind: "acp"; readonly raw: string }
    | { readonly kind: "files-all"; readonly raw: string; readonly access: WorkspaceFileAccessLevel }
    | {
          readonly kind: "files-workspace";
          readonly raw: string;
          readonly access: WorkspaceFileAccessLevel;
          readonly workspaceId: number;
      }
    | { readonly kind: "neutral"; readonly raw: string }
    | { readonly kind: "malformed"; readonly raw: string };

export interface PrincipalCapabilities {
    readonly fullAuthority: boolean;
    readonly acp: boolean;
    readonly filesAll: FileAccessLevel;
    readonly filesByWorkspace: ReadonlyMap<number, WorkspaceFileAccessLevel>;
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

const POSITIVE_WORKSPACE_ID = /^[1-9]\d*$/u;

const maxAccess = (a: FileAccessLevel, b: FileAccessLevel): FileAccessLevel => {
    if (a === "write" || b === "write") return "write";
    if (a === "read" || b === "read") return "read";
    return "none";
};

const maxWorkspaceAccess = (
    a: WorkspaceFileAccessLevel | undefined,
    b: WorkspaceFileAccessLevel,
): WorkspaceFileAccessLevel => (a === "write" || b === "write" ? "write" : "read");

export const isCapabilityNamespaceScope = (scope: string): boolean => {
    const colon = scope.indexOf(":");
    const prefix = (colon === -1 ? scope : scope.slice(0, colon)).toLowerCase();
    return prefix === "acp" || prefix === "files";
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
        return segments.length === 1
            ? { kind: "acp", raw }
            : { kind: "malformed", raw };
    }
    if (head === "files") {
        const access = segments[1];
        if (access !== "read" && access !== "write") {
            return { kind: "malformed", raw };
        }
        if (segments.length === 2) {
            return { kind: "files-all", raw, access };
        }
        if (segments.length === 3 && segments[2] !== undefined && POSITIVE_WORKSPACE_ID.test(segments[2])) {
            const workspaceId = Number(segments[2]);
            if (Number.isSafeInteger(workspaceId) && workspaceId >= 1) {
                return { kind: "files-workspace", raw, access, workspaceId };
            }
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

export const configuredCapabilityScopes = (scopesSupported: readonly string[] | undefined): readonly string[] => {
    if (scopesSupported === undefined) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of scopesSupported) {
        const parsed = parseCapabilityScope(raw);
        if (parsed.kind === "acp" || parsed.kind === "files-all" || parsed.kind === "files-workspace") {
            if (!seen.has(parsed.raw)) {
                seen.add(parsed.raw);
                out.push(parsed.raw);
            }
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
    let filesAll: FileAccessLevel = "none";
    const filesByWorkspace = new Map<number, WorkspaceFileAccessLevel>();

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
                filesAll: "write",
                filesByWorkspace: new Map(),
                hasRecognizedCapability: false,
                malformedScopes: [],
            },
        };
    }

    if (hasAcp) {
        return {
            ok: true,
            capabilities: {
                fullAuthority: true,
                acp: true,
                filesAll: "write",
                filesByWorkspace,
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
            filesAll,
            filesByWorkspace,
            hasRecognizedCapability: true,
            malformedScopes: [],
        },
    };
};

export const effectiveWorkspaceFileAccess = (
    capabilities: PrincipalCapabilities,
    workspaceId: number,
): FileAccessLevel => {
    if (capabilities.acp || capabilities.fullAuthority) return "write";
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
    if (capabilities.acp || capabilities.fullAuthority) return "write";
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
    return workspaceIds.some((id) => (capabilities.filesByWorkspace.get(id) ?? "none") !== "none");
};
