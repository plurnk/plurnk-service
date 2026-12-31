# @plurnk/plurnk-mcp

Outbound [Model Context Protocol](https://modelcontextprotocol.io/) host and inbound `/mcp` Streamable HTTP server module for `plurnk-service` (wire revision `2026-07-28` with negotiate-and-degrade peer support, `io.modelcontextprotocol/tasks`, and SEP-2640 `io.modelcontextprotocol/skills`).

## Outbound host & configuration

Definitions resolve by whole-entry precedence: `workspace.mcp` > `service.mcp` > `PLURNK_MCP_<alias>` > `<project>/{.agents/mcp.json,.agents/mcp.d/*.json,.mcp.json}` > `$XDG_CONFIG_HOME/plurnk/{mcp.json,mcp.d/*.json}` > `$XDG_CONFIG_HOME/agents/{mcp.json,mcp.d/*.json}` > `~/.agents/{mcp.json,mcp.d/*.json}` > `$XDG_CONFIG_DIRS/{plurnk,agents}/{mcp.json,mcp.d/*.json}`.

```dotenv
PLURNK_MCP_forge={"type":"streamable-http","url":"https://forge.example/mcp","authorization":{"type":"bearer","token":"${FORGE_TOKEN}"}}
PLURNK_MCP_forge_TOOLS=["issue_read","issue_search"]
```

| Surface | Contract |
| --- | --- |
| Transports | `stdio` (shell-free watchdog subprocess; strips `PLURNK_*` and model provider keys, layers service/workspace `env` and per-server secrets) and `streamable-http` (`${NAME}` header/auth expansion, manual redirects, SEP-2243 `x-mcp-header` validation). Tools with `annotations.readOnlyHint` run as `effect: "read"`; others run as proposal-gated `effect: "host"`. |
| Actions & schemas | `{service,workspace}.mcp.{list,discover,add,replace,enable,disable,remove}`, `{service,workspace}.mcp.oauth.{begin,complete}`, `{service,workspace}.mcp.secrets.{list,set,unset}`, `workspace.mcp.{complete,skills}`, and ACPv2 `mcp:<alias>` toggles. Projects `mcp:///<server>.md`, `mcp:///<server>.json`, and `mcp:///<server>/<encoded-tool>.json`. |
| Resources, prompts, & skills | Projects `<server>:///resources/<encoded-uri>`, `<server>:///prompts/<encoded-name>?arg=val`, and SEP-2640 remote skills at `<server>:///skills/<name>` (`skills/list`, `skills/get`, SHA-256-verified resource reads). |
| OAuth & secrets | PKCE OAuth grants (`.oauth-key`) and per-server secret maps (`secrets-<alias>.enc` under `.secrets-key`) persist as `0600` AES-256-GCM files outside SQLite and `share`. Aliases holding workspace secrets refuse model mutations with `403 mcp-client-protected`. |
| Operator & egress knobs | `PLURNK_MCP_ENABLED`, `PLURNK_MCP_<alias>_{ENABLED,TOOLS,WORKSPACE,SESSION,TRACE_PROPAGATION}`, `PLURNK_MCP_REGISTRY_{URL,AUTH,LIMIT}`, `PLURNK_MCP_{CONNECT,REQUEST}_TIMEOUT_MS`, `PLURNK_MCP_RETRY_{FLOOR,CEILING}_MS`, `PLURNK_MCP_ALLOW_ORIGIN`, `PLURNK_MCP_TRACE_PROPAGATION`, and non-host egress confinement `PLURNK_MCP_WORKSPACE_TRANSPORTS`, `PLURNK_MCP_PUBLIC_ONLY`, `PLURNK_MCP_HTTPS_ONLY`, `PLURNK_MCP_HOSTS`, `PLURNK_MCP_MAX_RESPONSE_BYTES`. |

## Inbound `/mcp` server

Mounts `/mcp`, `/mcp/<workspace>`, `/mcp/<workspace>/<session>`, `/mcp[/<workspace>[/<session>]]/server-card`, and `/.well-known/ai-catalog.json` (`_plurnk` rejected `400 session-reserved`; discovery, Server Cards, and catalog reads never auto-create workspaces or sessions):

- **Task-backed `send` delegation:** Exposes a singular `send` tool (`{ text, session?, attachments?, reply?, actor? }`) driving model sessions directly via `io.modelcontextprotocol/tasks` (`CreateTaskResult`, stateless durable `tasks/get`, shared-session-safe `tasks/cancel`) with `2025-era` blocking fallback and `notifications/progress`.
- **Resources & SEP-2640 skills:** Exposes `skill://<alias>/SKILL.md` manifests, `skills/list`, `skills/get`, `resources/directory/read`, `skill://{+path}`, `plurnk:///messages/{session}/{loopId}/{replyId}/{index}/{+name}` reply `resource_link`s, `files:read`-gated `workspace:///{+path}`, pinned-route `plurnk:///status.json`, `plurnk:///recent.json`, and `log:///{loopSeq}/{turnSeq}/{sequence}/{op}`, and route-scoped `subscriptions/listen`.
- **2×2 WAG / OAuth capability matrix:** `files:read` without `session` exposes `tools: []` plus `workspace:///` and `skill://` ($0 inference spend); `session` without `files:read` exposes `[send]`, `skill://`, and explicit reply `resource_link`s while refusing `workspace:///` (`403` black-box specialist encapsulation); combined or `acp` grants expose both.

See [`SPEC.md`](SPEC.md) and [`.env.defaults`](.env.defaults).
