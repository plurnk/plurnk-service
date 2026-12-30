// {§mcp-configuration} {§mcp-declarative-skills} Definitions and independent controls share the resource environment dialect.
import {
    MCP_WORKSPACE_TRANSPORTS,
    SKILL_NAME,
    errnoCode,
    isRecord as isObject,
    type ApplicationMcpPolicy,
    type FunctionalityServiceDefinition,
    type McpServerDefinition,
    type McpWorkspaceTransport,
    type Notice,
} from "@plurnk/plurnk-contracts";
import { ConfigurationError, Knob, ResourceEnvironment, parseHostPatterns } from "@plurnk/plurnk-meta";
import { readDefinition } from "./definition.ts";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

const MCP_DROP_IN_FILE = /^[0-9A-Za-z_-]+\.json$/u;

const PREFIX = "PLURNK_MCP_";
const CONTROLS = [
    "CONNECT_TIMEOUT_MS",
    "REQUEST_TIMEOUT_MS",
    "RETRY_FLOOR_MS",
    "RETRY_CEILING_MS",
    "REGISTRY_URL",
    "REGISTRY_AUTH",
    "REGISTRY_LIMIT",
    "ALLOW_ORIGIN",
    "WORKSPACE_TRANSPORTS",
    "PUBLIC_ONLY",
    "HTTPS_ONLY",
    "MAX_RESPONSE_BYTES",
    "HOSTS",
    "TRACE_PROPAGATION",
    "EVENTS_POLL_FLOOR_MS",
    "EVENTS_HEARTBEAT_MS",
    "EVENTS_BUFFER_SIZE",
    "EVENTS_MAX_SUBSCRIPTIONS",
    "EVENTS_WEBHOOK_TTL_MS",
];
export const SERVER_NAME = /^[a-z][a-z0-9_-]*$/;
const ENV_REFERENCE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/gu;
const EXACT_ENV_REFERENCE = /^\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;

interface DeclaredSkillPin {
    readonly sha256?: string;
}

export type DeclaredSkillsMap = Readonly<Record<string, DeclaredSkillPin>>;

export interface ToolPolicy {
    // Exact enabled tool names; null enables every tool the server lists.
    readonly tools: readonly string[] | null;
    readonly skills?: DeclaredSkillsMap;
    readonly workspace?: string | readonly string[];
    readonly session?: string;
    readonly tracePropagation?: boolean;
}

export const expandReferences = (value: string, environ: NodeJS.ProcessEnv, field: string): string =>
    value.replaceAll(ENV_REFERENCE, (_match, name: string) => {
        const resolved = environ[name];
        if (resolved === undefined) throw new Error(`${field} references missing environment variable ${name}.`);
        return resolved;
    });

const jsonStrings = (raw: string, field: string): string[] => {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (cause) {
        throw new ConfigurationError(field, `${field} must be a JSON array of strings.`, { cause });
    }
    if (!Array.isArray(parsed) || !parsed.every((value) => typeof value === "string")) {
        throw new ConfigurationError(field, `${field} must be a JSON array of strings.`);
    }
    return parsed;
};

const uniqueNames = (values: readonly string[], field: string, what: string): string[] => {
    const unique = new Set<string>();
    for (const value of values) {
        if (value.trim().length === 0) throw new ConfigurationError(field, `${field} contains an empty ${what}.`);
        if (unique.has(value)) throw new ConfigurationError(field, `${field} contains duplicate ${what} '${value}'.`);
        unique.add(value);
    }
    return [...unique];
};

const workspaceSetting = (raw: string, field: string): string | readonly string[] | undefined => {
    if (raw.length === 0) return undefined;
    if (raw.trim().length === 0) {
        throw new ConfigurationError(field, `${field} must be a non-empty workspace name or JSON array of workspace names.`);
    }
    if (raw.startsWith("[")) {
        const values = uniqueNames(jsonStrings(raw, field), field, "workspace name");
        if (values.length === 0) {
            throw new ConfigurationError(field, `${field} must be a non-empty workspace name or JSON array of workspace names.`);
        }
        if (values.includes("*") && values.length > 1) {
            throw new ConfigurationError(field, `${field} cannot combine '*' with named workspaces.`);
        }
        return values;
    }
    return raw;
};

const skillsSetting = (raw: string, field: string): DeclaredSkillsMap | undefined => {
    if (raw.length === 0) return undefined;
    const syntaxRefusal = `${field} must be a JSON array of skill names or a JSON object mapping skill names to optional sha256 pins.`;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (cause) {
        throw new ConfigurationError(field, syntaxRefusal, { cause });
    }
    if (parsed === "*") {
        throw new ConfigurationError(field, `${field}: wildcard '*' is forbidden; declare explicit skill names.`);
    }
    if (Array.isArray(parsed)) {
        const out: Record<string, DeclaredSkillPin> = {};
        for (const item of parsed) {
            if (typeof item !== "string") {
                throw new ConfigurationError(field, syntaxRefusal);
            }
            if (item === "*") {
                throw new ConfigurationError(field, `${field}: wildcard '*' is forbidden; declare explicit skill names.`);
            }
            if (!SKILL_NAME.test(item)) {
                throw new ConfigurationError(field, `${field} contains invalid skill name ${JSON.stringify(item)}.`);
            }
            if (Object.hasOwn(out, item)) {
                throw new ConfigurationError(field, `${field} contains duplicate skill name '${item}'.`);
            }
            out[item] = {};
        }
        return out;
    }
    if (isObject(parsed)) {
        const out: Record<string, DeclaredSkillPin> = {};
        for (const [name, value] of Object.entries(parsed)) {
            if (name === "*") {
                throw new ConfigurationError(field, `${field}: wildcard '*' is forbidden; declare explicit skill names.`);
            }
            if (!SKILL_NAME.test(name)) {
                throw new ConfigurationError(field, `${field} contains invalid skill name ${JSON.stringify(name)}.`);
            }
            if (!isObject(value)) {
                throw new ConfigurationError(field, `${field} skill '${name}' must map to an object.`);
            }
            for (const prop of Object.keys(value)) {
                if (prop !== "sha256") {
                    throw new ConfigurationError(field, `${field} skill '${name}' contains unsupported property '${prop}'.`);
                }
            }
            if (Object.hasOwn(value, "sha256") && value.sha256 !== undefined) {
                if (typeof value.sha256 !== "string" || !SHA256_HEX.test(value.sha256)) {
                    throw new ConfigurationError(
                        field,
                        `${field} skill '${name}' sha256 must be a 64-character lowercase hex digest.`,
                    );
                }
                out[name] = { sha256: value.sha256 };
            } else {
                out[name] = {};
            }
        }
        return out;
    }
    throw new ConfigurationError(field, syntaxRefusal);
};

const configuration = (environ: NodeJS.ProcessEnv) => {
    const resources = new ResourceEnvironment(PREFIX, { controls: CONTROLS, settings: ["TOOLS", "SKILLS", "WORKSPACE", "SESSION", "TRACE_PROPAGATION"] }, environ);
    const tools = new Map([...resources.settings("TOOLS")].map(([alias, { key, value }]) => [
        alias,
        value.length === 0 ? null : uniqueNames(jsonStrings(value, key), key, "tool name"),
    ] as const));
    const skills = new Map<string, DeclaredSkillsMap>();
    for (const [alias, { key, value }] of resources.settings("SKILLS")) {
        const parsed = skillsSetting(value, key);
        if (parsed !== undefined) skills.set(alias, parsed);
    }
    const workspaces = new Map<string, string | readonly string[]>();
    for (const [alias, { key, value }] of resources.settings("WORKSPACE")) {
        const parsed = workspaceSetting(value, key);
        if (parsed !== undefined) workspaces.set(alias, parsed);
    }
    const sessions = new Map<string, string>();
    for (const [alias, { key, value }] of resources.settings("SESSION")) {
        if (value.length === 0) continue;
        if (value.trim().length === 0) {
            throw new ConfigurationError(key, `${key} must be a non-empty session name.`);
        }
        sessions.set(alias, value);
    }
    const tracePropagations = new Map<string, boolean>();
    for (const [alias, { key, value }] of resources.settings("TRACE_PROPAGATION")) {
        if (value.length === 0) continue;
        if (value !== "0" && value !== "1") {
            throw new ConfigurationError(key, `${key} must be 0 or 1; got ${JSON.stringify(value)}.`);
        }
        tracePropagations.set(alias, value === "1");
    }
    return { resources, tools, skills, workspaces, sessions, tracePropagations };
};

// Settings are validated even before their resource exists ({§env-knob}).
export const serverSettings = (alias: string, environ: NodeJS.ProcessEnv = process.env): ToolPolicy => {
    const config = configuration(environ);
    const envAlias = alias.replaceAll("_", "-");
    const skills = config.skills.get(envAlias);
    const workspace = config.workspaces.get(envAlias);
    const session = config.sessions.get(envAlias);
    const perAliasTrace = config.tracePropagations.get(envAlias);
    return {
        tools: config.tools.get(envAlias) ?? null,
        ...(skills === undefined ? {} : { skills }),
        ...(workspace === undefined ? {} : { workspace }),
        ...(session === undefined ? {} : { session }),
        ...(perAliasTrace === undefined ? {} : { tracePropagation: perAliasTrace }),
    };
};

// {§mcp-declarative-skills} PLURNK_MCP_<alias>_SKILLS (when defined, including '[]') overrides definition.plurnkSkills.
export const resolveDeclaredMcpSkills = (
    alias: string,
    definition: McpServerDefinition,
    environ: NodeJS.ProcessEnv = process.env,
): DeclaredSkillsMap => {
    const settings = serverSettings(alias, environ);
    if (settings.skills !== undefined) return settings.skills;
    const declared = definition.plurnkSkills;
    if (declared === undefined) return {};
    if (Array.isArray(declared)) {
        const out: Record<string, DeclaredSkillPin> = {};
        for (const name of declared) out[name] = {};
        return out;
    }
    const out: Record<string, DeclaredSkillPin> = {};
    for (const [name, pin] of Object.entries(declared)) {
        out[name] = pin.sha256 !== undefined ? { sha256: pin.sha256 } : {};
    }
    return out;
};

export const serviceDefinitions = (environ: NodeJS.ProcessEnv = process.env): Array<FunctionalityServiceDefinition & { definition: McpServerDefinition }> => {
    const { resources } = configuration(environ);
    return [...resources.definitions].map(([alias, { key, value }]) => {
        let definition: McpServerDefinition;
        try {
            definition = readDefinition(JSON.parse(value), alias);
        } catch (cause) {
            throw new ConfigurationError(key, `${key} must be an MCP server definition.`, { cause });
        }
        const posture = resources.posture(alias);
        return { alias, definition, enabled: posture === "active", posture, provenance: { kind: "environment", source: key } };
    });
};

const listMcpDropInFilesDescending = async (directory: string): Promise<readonly string[]> => {
    const dropInDir = join(directory, "mcp.d");
    let entries;
    try {
        entries = await readdir(dropInDir, { withFileTypes: true });
    } catch (cause) {
        if (errnoCode(cause) === "ENOENT" || errnoCode(cause) === "ENOTDIR") return [];
        throw new ConfigurationError(dropInDir, `${dropInDir} could not be read.`, { cause });
    }
    const names: string[] = [];
    for (const entry of entries) {
        if (!MCP_DROP_IN_FILE.test(entry.name)) continue;
        const fullPath = resolve(dropInDir, entry.name);
        if (entry.isFile()) {
            names.push(entry.name);
            continue;
        }
        if (entry.isSymbolicLink()) {
            try {
                if ((await stat(fullPath)).isFile()) names.push(entry.name);
            } catch {
                // Dangling symlink or unreadable target is skipped.
            }
        }
    }
    names.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
    return names.map((name) => join(dropInDir, name));
};

// {§mcp-configuration} Files supply definitions, not installations or another lifecycle.
export const configuredDefinitions = async (
    directories: readonly string[],
    environ: NodeJS.ProcessEnv = process.env,
    report?: (notice: Notice) => void,
): Promise<Array<FunctionalityServiceDefinition & { definition: McpServerDefinition }>> => {
    const { resources } = configuration(environ);
    const selected = new Map(serviceDefinitions(environ).map((entry) => [entry.alias, entry]));
    const seen = new Set(selected.keys());
    const addDocumentFile = async (file: string): Promise<void> => {
        let contents: string;
        try {
            contents = await readFile(file, "utf8");
        } catch (cause) {
            if (errnoCode(cause) === "ENOENT") return;
            throw new ConfigurationError(file, `${file} could not be read.`, { cause });
        }
        let document: unknown;
        try { document = JSON.parse(contents); } catch (cause) {
            throw new ConfigurationError(file, `${file} must contain valid JSON.`, { cause });
        }
        if (!isObject(document) || !isObject(document.mcpServers)
            || Object.keys(document).some((key) => key !== "mcpServers" && key !== "$schema")
            || (document.$schema !== undefined && typeof document.$schema !== "string")) {
            throw new ConfigurationError(file, `${file} must contain a mcpServers object and, optionally, a string $schema.`);
        }
        for (const [alias, entry] of Object.entries(document.mcpServers)) {
            if (seen.has(alias)) continue;
            seen.add(alias);
            const reference = `/mcpServers/${alias.replaceAll("~", "~0").replaceAll("/", "~1")}`;
            const key = `${file}#${reference}`;
            let definition: McpServerDefinition;
            try {
                if (!isServerName(alias)) throw new TypeError("Server alias must match [a-z][a-z0-9_-]*.");
                if (!isObject(entry)) throw new TypeError("A server entry must be an object.");
                if (Object.hasOwn(entry, "name") && entry.name !== alias) {
                    throw new TypeError("The map key supplies the server name; entry name must match the map key or be omitted.");
                }
                const { name: _ignoredName, ...rest } = entry;
                const type = Object.hasOwn(rest, "type")
                    ? (rest.type === "http" ? "streamable-http" : rest.type)
                    : (Object.hasOwn(rest, "command") ? "stdio" : "streamable-http");
                definition = readDefinition({ ...rest, type }, alias);
            } catch (cause) {
                const configError = new ConfigurationError(key, `${key} must be a complete MCP server definition.`, { cause });
                if (report !== undefined) {
                    report({
                        source: "engine:configuration",
                        kind: "configuration_unavailable",
                        level: "warn",
                        owner: "mcp",
                        key: configError.key,
                        message: `${configError.message} This entry was skipped.`,
                    });
                    continue;
                }
                throw configError;
            }
            const posture = resources.posture(alias.replaceAll("_", "-"));
            selected.set(alias, { alias, definition, enabled: posture === "active", posture, provenance: { kind: "file", source: file, reference } });
        }
    };
    for (const source of directories) {
        if (source.endsWith(".json")) {
            await addDocumentFile(source);
            continue;
        }
        await addDocumentFile(join(source, "mcp.json"));
        for (const dropInFile of await listMcpDropInFilesDescending(source)) {
            await addDocumentFile(dropInFile);
        }
    }
    return [...selected.values()].toSorted((left, right) => left.alias.localeCompare(right.alias));
};

const isServerName = (name: string): boolean => SERVER_NAME.test(name);

export const connectTimeoutMs = (environ: NodeJS.ProcessEnv = process.env): number =>
    Knob.integer("PLURNK_MCP_CONNECT_TIMEOUT_MS", 1, environ);
// {§mcp-authority} — every retry the adapter schedules doubles its delay from the floor to the ceiling.
export interface RetryPacing {
    readonly floorMs: number;
    readonly ceilingMs: number;
}

export const retryPacing = (environ: NodeJS.ProcessEnv = process.env): RetryPacing => {
    const pacing = {
        floorMs: Knob.integer("PLURNK_MCP_RETRY_FLOOR_MS", 1, environ),
        ceilingMs: Knob.integer("PLURNK_MCP_RETRY_CEILING_MS", 1, environ),
    };
    if (pacing.ceilingMs < pacing.floorMs) {
        throw new ConfigurationError("PLURNK_MCP_RETRY_CEILING_MS", `PLURNK_MCP_RETRY_CEILING_MS (${pacing.ceilingMs}) must be at least PLURNK_MCP_RETRY_FLOOR_MS (${pacing.floorMs}).`);
    }
    return pacing;
};

export const retryDelayMs = ({ floorMs, ceilingMs }: RetryPacing, attempt: number): number =>
    Math.min(floorMs * (2 ** attempt), ceilingMs);

// {§mcp-module} — the registry `discover` searches, or null when the operator names none.
export type RegistryAuthorization =
    | { readonly type: "bearer"; readonly token: string }
    | { readonly type: "wag"; readonly scope?: string; readonly issuer?: string; readonly audience?: string };

export interface RegistrySettings {
    readonly url: string | null;
    readonly limit: number;
    readonly auth: RegistryAuthorization | null;
}

const parseRegistryAuth = (raw: string): RegistryAuthorization | null => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    if (trimmed === "wag") return { type: "wag" };
    if (EXACT_ENV_REFERENCE.test(trimmed)) return { type: "bearer", token: trimmed };
    const syntaxRefusal =
        'PLURNK_MCP_REGISTRY_AUTH must be empty, "wag", an environment reference "${VAR}" / "${env:VAR}", or {"type":"bearer"|"wag",...}.';
    if (!trimmed.startsWith("{")) {
        throw new ConfigurationError("PLURNK_MCP_REGISTRY_AUTH", syntaxRefusal);
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed);
    } catch (cause) {
        throw new ConfigurationError("PLURNK_MCP_REGISTRY_AUTH", syntaxRefusal, { cause });
    }
    if (!isObject(parsed)) {
        throw new ConfigurationError("PLURNK_MCP_REGISTRY_AUTH", syntaxRefusal);
    }
    if (parsed.type === "bearer") {
        const keys = Object.keys(parsed);
        if (keys.some((k) => k !== "type" && k !== "token") || typeof parsed.token !== "string") {
            throw new ConfigurationError("PLURNK_MCP_REGISTRY_AUTH", syntaxRefusal);
        }
        if (!EXACT_ENV_REFERENCE.test(parsed.token)) {
            throw new ConfigurationError(
                "PLURNK_MCP_REGISTRY_AUTH",
                'PLURNK_MCP_REGISTRY_AUTH bearer token must be a symbolic environment reference such as "${MCP_REGISTRY_TOKEN}".',
            );
        }
        return { type: "bearer", token: parsed.token };
    }
    if (parsed.type === "wag") {
        const allowedKeys = new Set(["type", "scope", "issuer", "audience"]);
        if (Object.keys(parsed).some((k) => !allowedKeys.has(k))) {
            throw new ConfigurationError("PLURNK_MCP_REGISTRY_AUTH", syntaxRefusal);
        }
        const readOpt = (key: "scope" | "issuer" | "audience"): string | undefined => {
            const val = parsed[key];
            if (val === undefined) return undefined;
            if (typeof val !== "string" || val.trim().length === 0) {
                throw new ConfigurationError(
                    "PLURNK_MCP_REGISTRY_AUTH",
                    `PLURNK_MCP_REGISTRY_AUTH wag '${key}' must be a non-empty string.`,
                );
            }
            return val.trim();
        };
        const scope = readOpt("scope");
        const issuer = readOpt("issuer");
        const audience = readOpt("audience");
        return {
            type: "wag",
            ...(scope === undefined ? {} : { scope }),
            ...(issuer === undefined ? {} : { issuer }),
            ...(audience === undefined ? {} : { audience }),
        };
    }
    throw new ConfigurationError("PLURNK_MCP_REGISTRY_AUTH", syntaxRefusal);
};

export const registrySettings = (environ: NodeJS.ProcessEnv = process.env): RegistrySettings => {
    const raw = Knob.text("PLURNK_MCP_REGISTRY_URL", environ);
    if (raw.length > 0) {
        const refusal = "PLURNK_MCP_REGISTRY_URL must be an HTTP or HTTPS URL.";
        let url: URL;
        try {
            url = new URL(raw);
        } catch (cause) {
            throw new ConfigurationError("PLURNK_MCP_REGISTRY_URL", refusal, { cause });
        }
        if (url.protocol !== "https:" && url.protocol !== "http:") throw new ConfigurationError("PLURNK_MCP_REGISTRY_URL", refusal);
    }
    const auth = parseRegistryAuth(Knob.text("PLURNK_MCP_REGISTRY_AUTH", environ));
    const limit = Knob.integer("PLURNK_MCP_REGISTRY_LIMIT", 1, environ);
    return { url: raw.length === 0 ? null : raw, limit, auth };
};

export const requestTimeoutMs = (environ: NodeJS.ProcessEnv = process.env): number =>
    Knob.integer("PLURNK_MCP_REQUEST_TIMEOUT_MS", 1, environ);

// {§mcp-http-server} {§mcp-configuration} — the CORS origin allowed on `/mcp`; empty omits CORS headers.
export const allowOrigin = (environ: NodeJS.ProcessEnv = process.env): string =>
    Knob.text("PLURNK_MCP_ALLOW_ORIGIN", environ);

// {§mcp-configuration} — admitted transports for non-operator (workspace and project `.agents/mcp.json`) definitions.
export const workspaceTransports = (environ: NodeJS.ProcessEnv = process.env): readonly McpWorkspaceTransport[] => {
    const raw = Knob.list("PLURNK_MCP_WORKSPACE_TRANSPORTS", environ);
    const seen = new Set<McpWorkspaceTransport>();
    for (const token of raw) {
        const matched = MCP_WORKSPACE_TRANSPORTS.find((item) => item === token);
        if (matched === undefined) {
            throw new ConfigurationError(
                "PLURNK_MCP_WORKSPACE_TRANSPORTS",
                `PLURNK_MCP_WORKSPACE_TRANSPORTS names unknown transport '${token}'; each entry must be one of ${MCP_WORKSPACE_TRANSPORTS.join(", ")}.`,
            );
        }
        seen.add(matched);
    }
    return [...seen];
};

// {§mcp-configuration} — public-address SSRF, TLS, host allowlist, and response-size guards.
export const publicOnly = (environ: NodeJS.ProcessEnv = process.env): boolean =>
    Knob.flag("PLURNK_MCP_PUBLIC_ONLY", environ);

export const httpsOnly = (environ: NodeJS.ProcessEnv = process.env): boolean =>
    Knob.flag("PLURNK_MCP_HTTPS_ONLY", environ);

export const maxResponseBytes = (environ: NodeJS.ProcessEnv = process.env): number => {
    const value = Knob.integer("PLURNK_MCP_MAX_RESPONSE_BYTES", -1, environ);
    if (value === 0) {
        throw new ConfigurationError(
            "PLURNK_MCP_MAX_RESPONSE_BYTES",
            "PLURNK_MCP_MAX_RESPONSE_BYTES must be -1 (unbounded) or a positive integer; got 0.",
        );
    }
    return value;
};

export const mcpHosts = (environ: NodeJS.ProcessEnv = process.env): readonly string[] | null =>
    parseHostPatterns(environ.PLURNK_MCP_HOSTS, "PLURNK_MCP_HOSTS");

export const tracePropagation = (environ: NodeJS.ProcessEnv = process.env): boolean =>
    Knob.flag("PLURNK_MCP_TRACE_PROPAGATION", environ);

export const eventsPollFloorMs = (environ: NodeJS.ProcessEnv = process.env): number =>
    Knob.integer("PLURNK_MCP_EVENTS_POLL_FLOOR_MS", 1, environ);

export const eventsHeartbeatMs = (environ: NodeJS.ProcessEnv = process.env): number =>
    Knob.integer("PLURNK_MCP_EVENTS_HEARTBEAT_MS", 1, environ);

export const eventsBufferSize = (environ: NodeJS.ProcessEnv = process.env): number =>
    Knob.integer("PLURNK_MCP_EVENTS_BUFFER_SIZE", 1, environ);

export const eventsMaxSubscriptions = (environ: NodeJS.ProcessEnv = process.env): number =>
    Knob.integer("PLURNK_MCP_EVENTS_MAX_SUBSCRIPTIONS", 1, environ);

export const eventsWebhookTtlMs = (environ: NodeJS.ProcessEnv = process.env): number =>
    Knob.integer("PLURNK_MCP_EVENTS_WEBHOOK_TTL_MS", 1, environ);

export const mcpPolicy = (environ: NodeJS.ProcessEnv = process.env): ApplicationMcpPolicy => {
    const requireHttps = httpsOnly(environ);
    const hosts = mcpHosts(environ);
    return {
        workspaceTransports: workspaceTransports(environ),
        publicOnly: publicOnly(environ),
        ...(requireHttps ? { httpsOnly: true } : {}),
        ...(hosts === null ? {} : { hosts }),
    };
};

export const validateConfiguration = (environ: NodeJS.ProcessEnv = process.env): void => {
    serviceDefinitions(environ);
    connectTimeoutMs(environ);
    requestTimeoutMs(environ);
    retryPacing(environ);
    registrySettings(environ);
    allowOrigin(environ);
    workspaceTransports(environ);
    publicOnly(environ);
    httpsOnly(environ);
    maxResponseBytes(environ);
    mcpHosts(environ);
    tracePropagation(environ);
    eventsPollFloorMs(environ);
    eventsHeartbeatMs(environ);
    eventsBufferSize(environ);
    eventsMaxSubscriptions(environ);
    eventsWebhookTtlMs(environ);
};
