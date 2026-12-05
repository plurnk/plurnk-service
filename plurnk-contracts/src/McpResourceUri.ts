// {§mcp-server-definition} Zero-dependency, browser-safe MCP resource URI helpers.
const RESOURCE_PREFIX = "/resources/";

export const resourcePath = (uri: string): string =>
    `${RESOURCE_PREFIX}${encodeURIComponent(uri)}`;

export const buildMcpResourceUri = (alias: string, uri: string): string => {
    const trimmed = alias.trim();
    if (!/^[a-z][a-z0-9_-]*$/u.test(trimmed)) {
        throw new RangeError(`Invalid MCP server alias '${alias}'.`);
    }
    return `${trimmed}://${resourcePath(uri)}`;
};
