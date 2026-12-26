# Upstream Standards Matrix

Generated deterministically from `deps-waivers.json` (`npm run standards:write`; verified offline by `npm run standards:check` and online by `npm run standards:drift`, {§standards-watcher}).

## Protocol SDKs

| Package | Workspaces | Pin | Verified | Budget |
| --- | --- | --- | --- | --- |
| `@agentclientprotocol/sdk` | `plurnk-acp` | `2.16.1` (caret) | 2026-12-25 | 14d |
| `@earendil-works/pi-ai` | `plurnk-providers` | `1.12.0` (exact) | 2026-12-25 | 14d |
| `@modelcontextprotocol/client` | `plurnk-mcp` | `2.6.0` (exact) | 2026-12-25 | 14d |
| `@modelcontextprotocol/core` | `plurnk-mcp` | `2.6.0` (exact) | 2026-12-25 | 14d |
| `@modelcontextprotocol/server` | `plurnk-core`, `plurnk-mcp` | `2.6.0` (exact) | 2026-12-25 | 14d |
| `@modelcontextprotocol/conformance` | `plurnk-mcp` | `0.2.0` (exact) | 2026-12-25 | 14d |

## Watched Specifications & Extensions

| Family | Standard | Upstream Pin | Disposition | Witness / Issue / Rationale | Verified |
| --- | --- | --- | --- | --- | --- |
| MCP | [Model Context Protocol (core schema)](https://github.com/modelcontextprotocol/modelcontextprotocol) | `de10e9ade1` | `adopted` | {§mcp-authority}, {§mcp-http-server} · `plurnk-mcp/src/McpServerModule.test.ts` | 2026-12-26 |
| MCP | [MCP Tasks Extension (SEP-2663)](https://github.com/modelcontextprotocol/ext-tasks) | `09781e83a0` | `adopted` | {§mcp-tasks}, {§mcp-http-server} · `plurnk-mcp/src/McpServerModule.test.ts` | 2026-12-25 |
| MCP | [MCP Skills Extension (SEP-2640)](https://github.com/modelcontextprotocol/ext-skills) | `1556add740` | `adopted` | {§mcp-skills}, {§skills-sources} · `plurnk-mcp/src/McpResources.test.ts` | 2026-12-20 |
| MCP | [MCP Auth Extensions (Client Credentials & EMA)](https://github.com/modelcontextprotocol/ext-auth) | `7b5b697afa` | `adopted` | {§oauth-client-credentials}, {§mcp-ema}, {§auth-oauth} · `plurnk-mcp/src/ema.test.ts` · [#664](https://github.com/plurnk/plurnk-service/issues/664) | 2026-12-25 |
| MCP | [MCP Events Extension (SEP-3415)](https://github.com/modelcontextprotocol/ext-events) | `537c03d081` | `adopted` | {§mcp-events}, {§mcp-http-server} · `plurnk-mcp/src/Events.test.ts` · [#663](https://github.com/plurnk/plurnk-service/issues/663) | 2026-12-25 |
| MCP | [MCP Server Cards (SEP-2127)](https://github.com/modelcontextprotocol/ext-server-card) | `28db12c9b4` | `implementing` | [#1785](https://repo.possumtech.com/plurnk/plurnk-service/issues/1785) | 2026-12-25 |
| MCP | [MCP Apps Extension (SEP-1865)](https://github.com/modelcontextprotocol/ext-apps) | `28501ce9f6` | `excluded` | Plurnk is a headless/terminal/ACP agentic VM without an embedded MCP iframe chatbot UI host; plurnk-web renders native ACP surfaces instead. (Re-evaluate: MCP Apps defines a headless/non-DOM projection or plurnk-web adds sandboxed tool-UI rendering) | 2026-12-20 |
| ACP | [Agent Client Protocol v2](https://github.com/agentclientprotocol/agent-client-protocol) | `schema-v2.0.0-beta.9` | `adopted` | {§acp-daemon-client}, {§acp-plurnk-metadata} · `plurnk-acp/src/Module.test.ts` · [#704](https://github.com/plurnk/plurnk-service/issues/704) | 2026-12-22 |
| ACP | [Agent Client Protocol TCK](https://github.com/agentclientprotocol/acp-tck) | `9ac481c8f4` | `adopted` | {§acp-daemon-client}, {§acp-first-party-client-conformance} · `plurnk-acp/src/Module.test.ts` · [#667](https://github.com/plurnk/plurnk-service/issues/667) | 2026-12-25 |
| Skills | [Agent Skills Specification](https://github.com/agentskills/agentskills) | `83021e2be4` | `adopted` | {§agent-skills-directory}, {§skills-module} · `plurnk-agent-skills/src/SkillDirectory.test.ts` | 2026-12-25 |

## Tracked MCP SEPs

| SEP | Title | Upstream | Disposition | Witness / Issue / Rationale | Verified |
| --- | --- | --- | --- | --- | --- |
| [SEP-3543](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3543) | Make the MCP project a CVE Numbering Authority | `accepted` | `excluded` | Upstream governance and CVE Numbering Authority process SEP with no wire protocol surface. (Re-evaluate: Never (governance-only document)) | 2026-12-26 |
| [SEP-3498](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3498) | Separating Data Model from Transport Representation | `accepted` | `implementing` | [#1801](https://repo.possumtech.com/plurnk/plurnk-service/issues/1801) | 2026-12-25 |
| [SEP-3415](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3415) | Events Extension | `final` | `adopted` | {§mcp-events}, {§mcp-http-server} · `plurnk-mcp/src/Events.test.ts` · [#663](https://github.com/plurnk/plurnk-service/issues/663) | 2026-12-25 |
| [SEP-3392](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3392) | Extension Lifecycle | `final` | `excluded` | Upstream governance process SEP with no wire protocol surface. (Re-evaluate: Never (governance-only document)) | 2026-12-25 |
| [SEP-3371](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3371) | Consistent SDK Extension Points | `accepted` | `implementing` | [#1801](https://repo.possumtech.com/plurnk/plurnk-service/issues/1801) | 2026-12-25 |
| [SEP-2792](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2792) | Per-Request User Language Preference | `accepted` | `implementing` | [#1786](https://repo.possumtech.com/plurnk/plurnk-service/issues/1786) | 2026-12-25 |
| [SEP-2663](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2663) | Tasks Extension | `final` | `adopted` | {§mcp-tasks}, {§mcp-http-server} · `plurnk-mcp/src/McpServerModule.test.ts` | 2026-12-25 |
| [SEP-2640](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2640) | Skills Extension | `final` | `adopted` | {§mcp-skills}, {§skills-sources} · `plurnk-mcp/src/McpResources.test.ts` | 2026-12-25 |
| [SEP-2596](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2596) | Specification Feature Lifecycle and Deprecation Policy | `final` | `excluded` | Upstream governance process SEP with no wire protocol surface. (Re-evaluate: Never (governance-only document)) | 2026-12-25 |
| [SEP-2577](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2577) | Deprecate Roots, Sampling, and Logging | `final` | `adopted` | {§mcp-authority}, {§mcp-open-work} · `plurnk-mcp/src/client.test.ts` · [#1786](https://repo.possumtech.com/plurnk/plurnk-service/issues/1786) | 2026-12-25 |
| [SEP-2575](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2575) | Make MCP Stateless | `final` | `adopted` | {§mcp-authority}, {§mcp-http-server} · `plurnk-mcp/src/McpServerModule.test.ts` | 2026-12-25 |
| [SEP-2567](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2567) | Sessionless MCP via Explicit State Handles | `final` | `adopted` | {§mcp-authority}, {§mcp-http-server} · `plurnk-mcp/src/McpServerModule.test.ts` | 2026-12-25 |
| [SEP-2549](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2549) | TTL for List Results | `final` | `adopted` | {§mcp-authority} · `plurnk-mcp/src/McpResources.test.ts` | 2026-12-25 |
| [SEP-2484](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2484) | Require Conformance Tests for Standards Track SEPs to Reach Final Status | `final` | `excluded` | Upstream governance process SEP with no wire protocol surface. (Re-evaluate: Never (governance-only document)) | 2026-12-25 |
| [SEP-2468](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2468) | Recommend Issuer (iss) Parameter in MCP Auth Responses | `final` | `adopted` | {§oauth-continuation} · `plurnk-mcp/src/oauth.test.ts` | 2026-12-25 |
| [SEP-2352](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2352) | Clarify authorization server binding and migration | `final` | `adopted` | {§oauth-continuation} · `plurnk-mcp/src/oauth.test.ts` | 2026-12-25 |
| [SEP-2351](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2351) | Explicitly specify RFC 8414 well-known URI suffix for MCP | `final` | `adopted` | {§oauth-continuation}, {§auth-oauth} · `plurnk-mcp/src/oauth.test.ts` | 2026-12-25 |
| [SEP-2350](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2350) | Clarify client-side scope accumulation in step-up authorization | `final` | `adopted` | {§oauth-continuation} · `plurnk-mcp/src/oauth.test.ts` | 2026-12-25 |
| [SEP-2322](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2322) | Multi Round-Trip Requests | `final` | `adopted` | {§mcp-authority}, {§mcp-host-composition} · `plurnk-mcp/src/Mrtr.test.ts` | 2026-12-25 |
| [SEP-2260](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2260) | Require Server requests to be associated with a Client request | `final` | `adopted` | {§mcp-authority}, {§mcp-http-server} · `plurnk-mcp/src/Mrtr.test.ts` | 2026-12-25 |
| [SEP-2243](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2243) | HTTP Standardization (x-mcp-header) | `final` | `adopted` | {§mcp-transports}, {§mcp-model-projection} · `plurnk-mcp/src/HttpTransport.test.ts` | 2026-12-25 |
| [SEP-2207](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2207) | OIDC-flavored refresh token guidance | `final` | `adopted` | {§oauth-continuation} · `plurnk-mcp/src/oauth.test.ts` | 2026-12-25 |
| [SEP-2164](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2164) | Standardize resource not found error code (-32602) | `final` | `adopted` | {§mcp-http-server}, {§mcp-transports} · `plurnk-mcp/src/McpServerModule.test.ts` | 2026-12-25 |
| [SEP-2148](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2148) | MCP Contributor Ladder | `final` | `excluded` | Upstream governance process SEP with no wire protocol surface. (Re-evaluate: Never (governance-only document)) | 2026-12-25 |
| [SEP-2133](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2133) | Extensions framework for MCP | `final` | `adopted` | {§mcp-authority}, {§mcp-tasks}, {§mcp-skills} · `plurnk-mcp/src/McpServerModule.test.ts` | 2026-12-25 |
| [SEP-2106](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2106) | Tools inputSchema & outputSchema Conform to JSON Schema 2020-12 | `final` | `adopted` | {§mcp-authority}, {§mcp-http-server} · `plurnk-mcp/src/McpServerModule.test.ts` | 2026-12-25 |
| [SEP-1865](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/1865) | MCP Apps - Interactive User Interfaces for MCP | `final` | `excluded` | Embedded iframe UI host is outside Plurnk's headless/ACP VM perimeter. (Re-evaluate: Headless/non-DOM MCP Apps projection or sandboxed tool-UI support in plurnk-web) | 2026-12-25 |
| [SEP-646](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/646) | Enterprise-Managed Authorization Profile for MCP | `accepted` | `adopted` | {§mcp-ema}, {§auth-oauth} · `plurnk-mcp/src/ema.test.ts` · [#664](https://github.com/plurnk/plurnk-service/issues/664) | 2026-12-25 |
