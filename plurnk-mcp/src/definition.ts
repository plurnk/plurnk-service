import { isRecord, Validator, type McpServerDefinition } from "@plurnk/plurnk-contracts";

const ENV_PREFIXED_REFERENCE = /^\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/u;

const normalizeSymbolicReference = (value: unknown): unknown => {
    if (typeof value !== "string") return value;
    const match = ENV_PREFIXED_REFERENCE.exec(value);
    return match === null ? value : `\${${match[1]}}`;
};

const normalizeAuthorizationReferences = (authorization: unknown): unknown => {
    if (!isRecord(authorization)) return authorization;
    const normalized: Record<string, unknown> = { ...authorization };
    for (const key of ["token", "clientSecret", "idpClientSecret", "idToken"] as const) {
        if (Object.hasOwn(normalized, key)) {
            normalized[key] = normalizeSymbolicReference(normalized[key]);
        }
    }
    return normalized;
};

// {§mcp-server-definition} One admission path for configuration and live additions.
export const readDefinition = (input: unknown, alias?: string): McpServerDefinition => {
    let candidate = input;
    if (isRecord(input)) {
        const inferredType = !Object.hasOwn(input, "type") && (Object.hasOwn(input, "command") || Object.hasOwn(input, "url"))
            ? (Object.hasOwn(input, "command") ? "stdio" : "streamable-http")
            : (input.type === "http" ? "streamable-http" : undefined);
        const normalizedAuth = Object.hasOwn(input, "authorization")
            ? normalizeAuthorizationReferences(input.authorization)
            : undefined;
        if (inferredType !== undefined || normalizedAuth !== input.authorization) {
            candidate = {
                ...input,
                ...(inferredType === undefined ? {} : { type: inferredType }),
                ...(normalizedAuth === undefined ? {} : { authorization: normalizedAuth }),
            };
        }
    }
    const label = alias === undefined ? "MCP server" : `MCP server '${alias}'`;
    if (isRecord(candidate) && Array.isArray(candidate.plurnkSkills)) {
        const seen = new Set<string>();
        for (const skill of candidate.plurnkSkills) {
            if (typeof skill !== "string") continue;
            if (seen.has(skill)) {
                throw new TypeError(`${label} plurnkSkills contains duplicate skill '${skill}'.`);
            }
            seen.add(skill);
        }
    }
    const definition = structuredClone(Validator.assertMcpServerDefinition(candidate));
    if (Array.isArray(definition.plurnkWorkspace)) {
        const seen = new Set<string>();
        for (const ws of definition.plurnkWorkspace) {
            if (seen.has(ws)) {
                throw new TypeError(`${label} plurnkWorkspace contains duplicate workspace '${ws}'.`);
            }
            seen.add(ws);
        }
        if (seen.has("*") && seen.size > 1) {
            throw new TypeError(`${label} plurnkWorkspace cannot combine '*' with named workspaces.`);
        }
    }
    if (definition.type === "stdio") return definition;
    const url = new URL(definition.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new TypeError("An MCP endpoint must use HTTP or HTTPS.");
    }
    if (definition.authorization !== undefined && Object.keys(definition.headers ?? {}).some((name) => name.toLowerCase() === "authorization")) {
        throw new TypeError("An MCP definition cannot supply both authorization and an Authorization header.");
    }
    return definition;
};
