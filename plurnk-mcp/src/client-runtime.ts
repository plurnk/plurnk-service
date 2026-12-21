// {§mcp-module} — Lazy-loaded MCP client SDK, executor, resource scheme, OAuth continuation,
// and skills runtime so daemons without configured MCP servers retain zero MCP client SDK heap (#1578).
export {
    default as ServerConnection,
    AuthorizationRequiredError,
    isClientCredentialsRejection,
} from "./client.ts";
export { StdioWatchdog } from "./stdioWatchdog.ts";
export { SkillVerificationError } from "@modelcontextprotocol/client/ext/skills";
export {
    computeSkillCommit,
    fetchVerifiedSkillAsset,
    fetchVerifiedSkillFiles,
    fetchVerifiedSkillManifest,
} from "./skills.ts";
export {
    default as McpExecutor,
    runtimeDecl,
    runtimeDetails,
    runtimeServerSummary,
} from "./McpExecutor.ts";
export { default as McpResources } from "./McpResources.ts";
export { describePreparationCause, preparationError, unavailableRuntime } from "./attachment-runtime.ts";
export {
    beginOAuth,
    beginServiceOAuth,
    completeOAuth,
    completePromptOrResource,
    completeServiceOAuth,
} from "./continuation.ts";
