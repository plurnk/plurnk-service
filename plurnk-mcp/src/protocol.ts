export const MCP_PROTOCOL_VERSION = "2026-07-28";
export const MCP_TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
export const MCP_SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";
export const MCP_EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const MCP_OAUTH_CLIENT_CREDENTIALS_EXTENSION_ID = "io.modelcontextprotocol/oauth-client-credentials";
export const MCP_EMA_EXTENSION_ID = "io.modelcontextprotocol/enterprise-managed-authorization";

export const MCP_ERROR_HEADER_MISMATCH = -32_020;
export const MCP_ERROR_NOT_FOUND = -32_023;
export const MCP_ERROR_FORBIDDEN = -32_024;
export const MCP_ERROR_RESOURCE_EXHAUSTED = -32_025;
export const MCP_ERROR_UNSUPPORTED = -32_026;
export const MCP_ERROR_CALLBACK_ENDPOINT = -32_027;

export const staticClientCapabilities = (): {
    readonly elicitation: { readonly form: Record<string, never>; readonly url: Record<string, never> };
    readonly sampling: Record<string, never>;
    readonly extensions: Readonly<Record<string, Record<string, never>>>;
} => ({
    elicitation: { form: {}, url: {} },
    sampling: {},
    extensions: {
        [MCP_TASKS_EXTENSION_ID]: {},
        [MCP_SKILLS_EXTENSION_ID]: {},
        [MCP_EVENTS_EXTENSION_ID]: {},
    },
});
