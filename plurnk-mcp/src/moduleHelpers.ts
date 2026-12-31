// {§mcp-module} {§mcp-configuration} {§mcp-skills} {§mcp-declarative-skills} {§client-collection-browsing}
// Registry candidate discovery, workspace definition confinement policy, resident startup, and SEP-2640 skills.
import {
    isRecord,
    parseFunctionalityProvenance,
    type FunctionalityCandidate,
    type FunctionalityDiscoverPage,
    type FunctionalityDiscoverQuery,
    type FunctionalityOrigin,
    type FunctionalityProvenance,
    type McpServerDefinition,
    type WorkloadIdentityFace,
} from "@plurnk/plurnk-contracts";
import type { ModuleSetupSeam } from "@plurnk/plurnk-modules";
import { ConfigurationError, isPublicUrl, matchesHostPatterns } from "@plurnk/plurnk-meta";
import type ServerConnection from "./client.ts";
import type * as ClientRuntimeModule from "./client-runtime.ts";
import {
    configuredDefinitions,
    connectTimeoutMs,
    expandReferences,
    httpsOnly,
    maxResponseBytes,
    mcpHosts,
    mcpPolicy,
    resolveDeclaredMcpSkills,
    serverSettings,
    serviceDefinitions,
    workspaceTransports,
    type RegistryAuthorization,
} from "./config.ts";
import { readDefinition } from "./definition.ts";
import {
    matchesWorkspaceBinding,
    rawSessionBinding,
    rawWorkspaceBinding,
    type OpenWorkCoordinator,
    type StartSeam,
} from "./openWork.ts";
import {
    RegistryError,
    registryEntries,
    searchRegistry,
    type RegistryAuthContext,
    type RegistrySearchPage,
} from "./registry.ts";
import { actionError, assertActionKeys, isDeterministicMcpFailure, requiredString } from "./attachment.ts";
import {
    discoverMcpServerCards,
    isBareDomainQuery,
    isHttpDiscoveryUrl,
    tryDiscoverBareDomainCards,
} from "./serverCard.ts";
import type { WagAuthProvider } from "./wag.ts";

export interface Registry {
    readonly url: string;
    readonly limit: number;
    readonly auth?: RegistryAuthorization | null;
    readonly operatorEnvironment?: () => NodeJS.ProcessEnv;
    readonly getWorkloadIdentity?: () => WorkloadIdentityFace | null;
}

const registryWagProviders = new WeakMap<Registry, WagAuthProvider>();

const buildRegistryAuthResolver = (
    env: NodeJS.ProcessEnv,
    registry: Registry,
): ((ctx: RegistryAuthContext) => Promise<string | undefined>) | undefined => {
    const auth = registry.auth ?? null;
    if (auth === null) return undefined;
    if (auth.type === "bearer") {
        return async ({ unauthorizedResponse }) => {
            if (unauthorizedResponse !== undefined) return undefined;
            const sourceEnv = registry.operatorEnvironment?.() ?? env;
            const token = expandReferences(auth.token, sourceEnv, "PLURNK_MCP_REGISTRY_AUTH").trim();
            if (token.length === 0) {
                throw new Error("PLURNK_MCP_REGISTRY_AUTH resolved to an empty bearer token.");
            }
            return `Bearer ${token}`;
        };
    }
    return async ({ endpoint, unauthorizedResponse, fetchFn }) => {
        let provider = registryWagProviders.get(registry);
        if (provider === undefined) {
            const { WagAuthProvider: ProviderCtor } = await import("./wag.ts");
            provider = new ProviderCtor({
                alias: "mcp-registry",
                serverUrl: endpoint.href,
                ...(auth.scope === undefined ? {} : { scope: auth.scope }),
                ...(auth.issuer === undefined ? {} : { expectedIssuer: auth.issuer }),
                ...(auth.audience === undefined ? {} : { audience: auth.audience }),
                defaultSubject: "agent/daemon",
                getWorkloadIdentity: () => registry.getWorkloadIdentity?.() ?? null,
            });
            registryWagProviders.set(registry, provider);
        }
        provider.bindFetch((input, init) => fetchFn(input, init));
        if (unauthorizedResponse !== undefined) {
            await provider.onUnauthorized({
                response: unauthorizedResponse,
                serverUrl: endpoint,
                fetchFn: (input, init) => fetchFn(input, init),
            });
        }
        const tok = await provider.token();
        return tok !== undefined && tok.length > 0 ? `Bearer ${tok}` : undefined;
    };
};

export const discoverRegistryCandidates = async (
    env: NodeJS.ProcessEnv,
    query: FunctionalityDiscoverQuery,
    registry: Registry,
): Promise<FunctionalityDiscoverPage> => {
    const { url, limit } = registry;
    const term = query.query?.trim();
    const effectiveLimit = query.limit !== undefined ? Math.min(Math.max(1, query.limit), 100) : limit;
    if (term !== undefined && term.length > 0 && query.cursor === undefined) {
        if (isHttpDiscoveryUrl(term)) {
            const direct = await discoverMcpServerCards(env, term);
            return { candidates: direct.slice(0, effectiveLimit) };
        }
        if (isBareDomainQuery(term)) {
            const domainCards = await tryDiscoverBareDomainCards(env, term);
            if (domainCards !== null) {
                return { candidates: domainCards.slice(0, effectiveLimit) };
            }
        }
    }
    const resolveAuthorization = buildRegistryAuthResolver(env, registry);
    let page: RegistrySearchPage;
    try {
        page = await searchRegistry({
            url,
            ...(term !== undefined && term.length > 0 ? { query: term } : {}),
            ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
            limit: effectiveLimit,
            timeoutMs: connectTimeoutMs(env),
            maxBytes: maxResponseBytes(env),
            ...(resolveAuthorization === undefined ? {} : { resolveAuthorization }),
        });
    } catch (cause) {
        const retryable = cause instanceof RegistryError
            ? cause.status === null || cause.status === 408 || cause.status === 429 || (cause.status >= 500 && cause.status !== 501 && cause.status !== 505)
            : !isDeterministicMcpFailure(cause);
        throw actionError("discover-failed", 502, cause instanceof RegistryError ? cause.message : `The MCP Registry search${term ? ` for '${term}'` : ""} failed.`, {
            ...(term !== undefined && term.length > 0 ? { query: term } : {}), retryable,
        }, cause);
    }
    let allowed: readonly string[];
    let requireHttps = false;
    let allowedHosts: readonly string[] | null = null;
    try {
        allowed = workspaceTransports(env);
        requireHttps = httpsOnly(env);
        allowedHosts = mcpHosts(env);
    } catch (cause) {
        if (!(cause instanceof ConfigurationError)) throw cause;
        allowed = [];
    }
    const candidates = page.servers
        .flatMap(registryEntries)
        .filter((found) => {
            if (!allowed.includes(found.entry.type)) return false;
            if (found.entry.type === "streamable-http") {
                const checkUrls: string[] = [found.entry.url];
                const entryAuth = found.entry.authorization;
                if (entryAuth?.type === "oauth" || entryAuth?.type === "wag") {
                    if (entryAuth.issuer !== undefined) checkUrls.push(entryAuth.issuer);
                }
                if (entryAuth?.type === "oauth" && "clientMetadataUrl" in entryAuth && entryAuth.clientMetadataUrl !== undefined) {
                    checkUrls.push(entryAuth.clientMetadataUrl);
                }
                for (const candidateUrl of checkUrls) {
                    if (requireHttps && !candidateUrl.startsWith("https://")) return false;
                    if (!matchesHostPatterns(candidateUrl, allowedHosts)) return false;
                }
            }
            return true;
        })
        .map((found): FunctionalityCandidate => ({
            alias: found.alias,
            summary: found.summary,
            definition: readDefinition(structuredClone(found.entry), found.alias),
            provenance: { kind: "registry", source: url, reference: found.reference },
        }));
    return {
        candidates,
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    };
};

export const assertWorkspaceDefinitionPolicy = async (
    env: NodeJS.ProcessEnv,
    alias: string,
    definition: McpServerDefinition,
): Promise<void> => {
    let policy: ReturnType<typeof mcpPolicy>;
    try {
        policy = mcpPolicy(env);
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
    const allowed = policy.workspaceTransports;
    if (!allowed.includes(definition.type)) {
        throw actionError(
            "mcp-transport-forbidden",
            403,
            `MCP transport '${definition.type}' is disabled for workspace definitions by operator policy.`,
            {
                server: alias,
                type: definition.type,
                allowedTransports: [...allowed],
                retryable: false,
            },
        );
    }
    if (definition.type === "streamable-http") {
        const urls: string[] = [definition.url];
        const auth = definition.authorization;
        if (
            auth?.type === "oauth" ||
            auth?.type === "client-credentials" ||
            auth?.type === "wag" ||
            auth?.type === "enterprise-managed"
        ) {
            if (auth.issuer !== undefined) urls.push(auth.issuer);
        }
        if (auth?.type === "enterprise-managed") {
            urls.push(auth.idpIssuer);
        }
        if (auth?.type === "oauth" && "clientMetadataUrl" in auth && auth.clientMetadataUrl !== undefined) {
            urls.push(auth.clientMetadataUrl);
        }
        const permittedProtocols = policy.httpsOnly === true ? ["https:"] : ["http:", "https:"];
        for (const candidateUrl of urls) {
            if (policy.httpsOnly === true) {
                let protocol = "";
                try {
                    protocol = new URL(candidateUrl).protocol;
                } catch {
                    protocol = "";
                }
                if (protocol !== "https:") {
                    throw actionError(
                        "mcp-url-forbidden",
                        403,
                        `MCP server '${alias}' uses plain HTTP forbidden by operator policy.`,
                        {
                            server: alias,
                            url: candidateUrl,
                            retryable: false,
                        },
                    );
                }
            }
            if (policy.hosts !== undefined && policy.hosts !== null && !matchesHostPatterns(candidateUrl, policy.hosts)) {
                throw actionError(
                    "mcp-host-forbidden",
                    403,
                    `MCP server '${alias}' targets a host outside the operator's MCP host policy.`,
                    {
                        server: alias,
                        url: candidateUrl,
                        retryable: false,
                    },
                );
            }
            if (policy.publicOnly && !(await isPublicUrl(candidateUrl, { protocols: permittedProtocols }))) {
                throw actionError(
                    "mcp-url-forbidden",
                    403,
                    `MCP server '${alias}' targets a non-public URL forbidden by operator policy.`,
                    {
                        server: alias,
                        url: candidateUrl,
                        retryable: false,
                    },
                );
            }
        }
    }
};

export const startResidentWorkspaces = async ({
    env,
    seam,
    openWork,
    workspacePaths,
    servicePaths,
}: {
    readonly env: NodeJS.ProcessEnv;
    readonly seam: StartSeam;
    readonly openWork: OpenWorkCoordinator;
    readonly workspacePaths: ModuleSetupSeam["workspacePaths"];
    readonly servicePaths?: ModuleSetupSeam["servicePaths"];
}): Promise<void> => {
    let envDefs: ReturnType<typeof serviceDefinitions>;
    try {
        envDefs = serviceDefinitions(env).filter((entry) => entry.enabled);
    } catch {
        return;
    }
    let workspaces = await seam.listWorkspaces({ archived: false });
    const needsBootstrapWorkspace = envDefs.some((entry) => {
        try {
            return rawWorkspaceBinding(entry.alias, entry.definition, env) !== undefined
                || rawSessionBinding(entry.alias, entry.definition, env) !== undefined;
        } catch {
            return false;
        }
    });
    if (workspaces.length === 0 && needsBootstrapWorkspace) {
        await openWork.ensureWorkspace("default");
        workspaces = await seam.listWorkspaces({ archived: false });
    }
    let operatorDefs = envDefs;
    if (servicePaths !== undefined || workspaces.length > 0) {
        try {
            const { configurationRoots } = servicePaths !== undefined
                ? servicePaths()
                : await workspacePaths(workspaces[0].id);
            const nonProjectDirs = configurationRoots
                .filter(({ scope }) => scope !== "project")
                .map(({ directory }) => directory);
            operatorDefs = (await configuredDefinitions(nonProjectDirs, env, () => {}))
                .filter((entry) => entry.enabled);
        } catch {
            // Invalid optional configuration is reported lazily during workspace sync ({§configuration-repair-path}).
        }
    }
    const wsConfigDirsCache = new Map<number, readonly string[]>();
    const configDirsForWorkspace = async (workspaceId: number): Promise<readonly string[]> => {
        const cached = wsConfigDirsCache.get(workspaceId);
        if (cached !== undefined) return cached;
        try {
            const { configurationRoots } = await workspacePaths(workspaceId);
            const dirs = configurationRoots.map(({ directory }) => directory);
            wsConfigDirsCache.set(workspaceId, dirs);
            return dirs;
        } catch {
            wsConfigDirsCache.set(workspaceId, []);
            return [];
        }
    };
    const activateIds = new Set<number>();
    for (const entry of operatorDefs) {
        let rawWs: string | readonly string[] | undefined;
        let rawSess: string | undefined;
        try {
            rawWs = rawWorkspaceBinding(entry.alias, entry.definition, env);
            rawSess = rawSessionBinding(entry.alias, entry.definition, env);
        } catch {
            continue;
        }
        if (rawWs === undefined && rawSess === undefined) continue;
        const targetWorkspaces: Array<{ readonly id: number; readonly name: string }> = [];
        if (rawWs === undefined || rawWs === "*" || (Array.isArray(rawWs) && rawWs.includes("*"))) {
            if (workspaces.length === 0) {
                const created = await openWork.ensureWorkspace("default");
                workspaces = await seam.listWorkspaces({ archived: false });
                targetWorkspaces.push(created);
            } else {
                for (const ws of workspaces) targetWorkspaces.push({ id: ws.id, name: ws.name });
            }
        } else {
            const names = typeof rawWs === "string" ? [rawWs] : [...rawWs];
            for (const name of names) {
                targetWorkspaces.push(await openWork.ensureWorkspace(name));
            }
        }
        const fileSourcePath = entry.provenance?.kind === "file" ? entry.provenance.source : undefined;
        for (const ws of targetWorkspaces) {
            if (fileSourcePath !== undefined) {
                const wsDirs = await configDirsForWorkspace(ws.id);
                const admittedByWorkspaceRoots = wsDirs.some(
                    (dir) => fileSourcePath === `${dir}/mcp.json` || fileSourcePath.startsWith(`${dir}/mcp.d/`),
                );
                if (!admittedByWorkspaceRoots) continue;
            }
            if (rawSess !== undefined && rawSess.length > 0 && !rawSess.includes("${")) {
                await openWork.ensureSession(ws.id, rawSess);
            }
            activateIds.add(ws.id);
        }
    }
    for (const workspaceId of activateIds) {
        await seam.activateWorkspace({ workspaceId });
    }
};

export const executeSkillsAction = async ({
    workspaceId,
    params,
    withServerConnection,
    loadClientRuntime,
}: {
    readonly workspaceId: number;
    readonly params: Readonly<Record<string, unknown>>;
    readonly withServerConnection: <T>(workspaceId: number, server: string, fn: (connection: ServerConnection) => Promise<T>) => Promise<T>;
    readonly loadClientRuntime: () => Promise<typeof ClientRuntimeModule>;
}): Promise<unknown> => {
    const server = requiredString(params, "server");
    const skillName = typeof params.skill === "string" && params.skill.length > 0 ? params.skill : undefined;
    const includeFiles = params.includeFiles === true;
    const includeManifest = params.includeManifest === true;
    const readPath = typeof params.readPath === "string" && params.readPath.length > 0 ? params.readPath : undefined;
    const verify = params.verify === true;
    return await withServerConnection(workspaceId, server, async (connection) => {
        const rt = await loadClientRuntime();
        try {
            const skills = await connection.skills();
            if (skillName === undefined) {
                const out = [];
                for (const s of skills) {
                    const main = verify ? await connection.readSkill(s) : undefined;
                    out.push({
                        name: s.frontmatter.name,
                        description: s.frontmatter.description,
                        uri: s.uri,
                        commit: rt.computeSkillCommit(s, main?.bytes),
                        dynamic: s.resources === "dynamic",
                    });
                }
                return { skills: out };
            }
            const matched = skills.find((s) => s.frontmatter.name === skillName);
            if (matched === undefined) return { found: false };
            if (readPath !== undefined) {
                const asset = await rt.fetchVerifiedSkillAsset(connection, matched, readPath);
                if (!asset.found) {
                    return { found: true, resourceFound: false };
                }
                return {
                    found: true,
                    resourceFound: true,
                    file: asset.file,
                };
            }
            if (includeFiles) {
                const verified = await rt.fetchVerifiedSkillFiles(connection, matched);
                return {
                    found: true,
                    skill: {
                        name: matched.frontmatter.name,
                        description: matched.frontmatter.description,
                        uri: matched.uri,
                        commit: verified.commit,
                        dynamic: matched.resources === "dynamic",
                        files: verified.files,
                    },
                };
            }
            if (includeManifest) {
                const manifest = await rt.fetchVerifiedSkillManifest(connection, matched);
                return {
                    found: true,
                    skill: {
                        name: matched.frontmatter.name,
                        description: matched.frontmatter.description,
                        uri: matched.uri,
                        commit: manifest.commit,
                        dynamic: matched.resources === "dynamic",
                        skillMdBase64: manifest.skillMdBase64,
                        resources: manifest.resources,
                    },
                };
            }
            const main = await connection.readSkill(matched);
            return {
                found: true,
                skill: {
                    name: matched.frontmatter.name,
                    description: matched.frontmatter.description,
                    uri: matched.uri,
                    commit: rt.computeSkillCommit(matched, main.bytes),
                    dynamic: matched.resources === "dynamic",
                },
            };
        } catch (cause) {
            if (cause instanceof rt.SkillVerificationError) {
                throw actionError(
                    "skill-verification-failed",
                    502,
                    cause.message,
                    { server, ...(skillName === undefined ? {} : { skill: skillName }), retryable: false },
                    cause,
                );
            }
            throw cause;
        }
    });
};

export interface DeclaredMcpSkillProjection {
    readonly alias: string;
    readonly server: string;
    readonly source: string;
    readonly sha256?: string;
    readonly origin: FunctionalityOrigin;
    readonly provenance: FunctionalityProvenance;
}

// {§mcp-event-watch} Canonical JSON serialization with recursively sorted object keys, free of SDK imports.
export const canonicalQueryJson = (value: unknown): string => {
    if (value === null || typeof value !== "object") {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalQueryJson(item)).join(",")}]`;
    }
    if (!isRecord(value)) {
        return JSON.stringify(value);
    }
    const entries = Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalQueryJson(v)}`).join(",")}}`;
};

// {§mcp-declarative-skills} Resolve configured/persisted workspace MCP skill declarations without network connections.
export const executeDeclaredSkillsAction = async ({
    workspaceId,
    params,
    env,
    workspacePaths,
    invokeList,
}: {
    readonly workspaceId: number;
    readonly params: Readonly<Record<string, unknown>>;
    readonly env: NodeJS.ProcessEnv;
    readonly workspacePaths: ModuleSetupSeam["workspacePaths"];
    readonly invokeList: (identity: { readonly workspaceId: number }) => Promise<{ readonly status: number; readonly body: unknown }>;
}): Promise<{ readonly skills: readonly DeclaredMcpSkillProjection[] }> => {
    assertActionKeys(params, []);
    const [{ workspaceName }, listing] = await Promise.all([
        workspacePaths(workspaceId),
        invokeList({ workspaceId }),
    ]);
    const rawItems = isRecord(listing.body) && Array.isArray(listing.body.definitions)
        ? listing.body.definitions
        : [];
    const enabledItems = rawItems
        .filter((item): item is Record<string, unknown> & { readonly alias: string } =>
            isRecord(item) && typeof item.alias === "string" && item.alias.length > 0 && item.state !== "disabled",
        )
        .toSorted((left, right) => left.alias.localeCompare(right.alias));
    const skills: DeclaredMcpSkillProjection[] = [];
    for (const item of enabledItems) {
        const serverAlias = item.alias;
        let definition: McpServerDefinition;
        try {
            definition = readDefinition(item.definition, serverAlias);
        } catch {
            continue;
        }
        if (!matchesWorkspaceBinding(serverAlias, definition, env, workspaceName)) {
            continue;
        }
        const settings = serverSettings(serverAlias, env);
        const declared = resolveDeclaredMcpSkills(serverAlias, definition, env);
        const itemOrigin: FunctionalityOrigin =
            settings.skills !== undefined
                ? "host"
                : item.origin === "host" || item.origin === "service" || item.origin === "workspace" || item.origin === "session"
                    ? item.origin
                    : "workspace";
        const itemProvenance = parseFunctionalityProvenance(item.provenance);
        for (const [skillName, pin] of Object.entries(declared).toSorted(([a], [b]) => a.localeCompare(b))) {
            const source = `${serverAlias}:///skills/${skillName}`;
            skills.push({
                alias: skillName,
                server: serverAlias,
                source,
                ...(pin.sha256 !== undefined ? { sha256: pin.sha256 } : {}),
                origin: itemOrigin,
                provenance: itemProvenance ?? { kind: "source", source },
            });
        }
    }
    return { skills };
};
