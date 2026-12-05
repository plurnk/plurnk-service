# @plurnk/plurnk-mcp

[Model Context Protocol](https://modelcontextprotocol.io/) outbound host and inbound `/mcp` server module for [`@plurnk/plurnk-service`](https://github.com/plurnk/plurnk-service). Wire authority: revision `2026-07-28` with negotiate-and-degrade peer support ({§mcp-authority}). Contract: [`SPEC.md`](./SPEC.md). Knobs: [`.env.defaults`](./.env.defaults).

## Configure outbound servers ({§mcp-configuration})

Precedence (whole-entry replacement): workspace overrides > service overrides > `PLURNK_MCP_<alias>` env > `.agents/mcp.json` > `$XDG_CONFIG_HOME/plurnk/mcp.json` > `$XDG_CONFIG_HOME/agents/mcp.json` > `~/.agents/mcp.json`.

```json
{
  "mcpServers": {
    "files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/abs/path"] },
    "forge": { "type": "streamable-http", "url": "https://forge.example/mcp", "headers": { "Authorization": "Bearer ${FORGE_TOKEN}" } }
  }
}
```

```dotenv
PLURNK_MCP_brave={"type":"stdio","command":"npx","args":["-y","@brave/brave-search-mcp-server@2.1.0"]}
PLURNK_MCP_brave_TOOLS=["brave_web_search","brave_news_search"]
PLURNK_MCP_forge_ENABLED=0
```

| Transport / Knob | Behavior |
|---|---|
| `stdio` | Spawns `command` + `args` without a shell in a workspace-owned state directory (unless absolute `cwd` is set); strips `PLURNK_*` and provider API keys, layers workspace `env` + server `env` ({§mcp-module}). |
| `streamable-http` | Connects to `url` with `headers` or `authorization` (`${VAR}` expanded at connect; redirects refused, {§mcp-transports}). |
| `PLURNK_MCP_ENABLED` / `PLURNK_MCP_<alias>_ENABLED` | Family and per-server enabledness (`_` encodes `-` in lowercase `<alias>`). |
| `PLURNK_MCP_<alias>_TOOLS` | JSON array of enabled tool names (`[]` enables none; unset/empty enables all). |
| `PLURNK_MCP_<alias>_WORKSPACE` / `_SESSION` | Scope bindings for inbound/outbound routing ({§mcp-configuration}). |
| `PLURNK_MCP_REGISTRY_URL` / `_LIMIT` | MCP Registry discovery endpoint (empty disables `discover`) and result cap. |
| `PLURNK_MCP_WORKSPACE_TRANSPORTS` | Comma-separated transports (`stdio,streamable-http` default; empty disables all) permitted for workspace and `<project>/.agents/mcp.json` definitions ({§mcp-configuration}). |
| `PLURNK_MCP_PUBLIC_ONLY` | `0` default; `1` enforces public-address SSRF checks on non-operator HTTP MCP endpoints and every OAuth hop ({§mcp-configuration}). |

Tools with `annotations.readOnlyHint` run with `effect: "read"`; all others use `effect: "host"` (proposal-gated).

## Workspace management & model projection

| Surface | Form |
|---|---|
| `_plurnk/action` / `mcp` tool (`server: "plurnk", tool: "mcp"`) | `{service,workspace}.mcp.{list,discover,add,replace,enable,disable,remove}`, `{service,workspace}.mcp.oauth.{begin,complete}`, `{service,workspace}.mcp.secrets.{list,set,unset}`, `workspace.mcp.complete` (`server`, `ref`, `argument`), `workspace.mcp.skills`. |
| ACPv2 toggle | `session/set_config_option` (`mcp:<alias>`). |
| Tool teaching & schemas | `mcp:///<server>.md` summary (`mcp` `{}`), `mcp:///<server>.json` catalog, and `mcp:///<server>/<encoded-tool>.json` full JSON Schema ({§tools-resource-materialization}). |
| Enabled tool | `mcp` wire tool call (`{ server: "<mcp>", tool: "<tool>", arguments: {...} }`); media/embedded outputs land under `resources/`, raw wire output under `#json`. |
| Server resources & prompts | `<server>:///resources/<encoded-uri>` and `<server>:///prompts/<encoded-name>?arg=val` via `find` and `read`. |

## Interactive OAuth & per-server secrets ({§oauth-continuation}, {§mcp-secrets})

| Stage | Behavior |
|---|---|
| Challenge | Anonymous 401/refusal marks the alias `authorization-required` without publishing partial tools ({§mcp-host-composition}). |
| Initiation | `/mcp [--scope workspace\|service] oauth <alias>` binds an ephemeral loopback port and calls `{service,workspace}.mcp.oauth.begin` (PKCE `S256`; optional `authorization.issuer` and `authorizationParams`). |
| Completion | `{service,workspace}.mcp.oauth.complete` returns `202`; tools publish at the next between-turn workspace boundary. |
| OAuth persistence | Grants persist encrypted (`0600` AES-256-GCM outside SQLite under `.oauth-key`), survive restarts, and auto-refresh until revoked, re-keyed, or redefined. `list` exposes `detail.grant` metadata only, never tokens. |
| Per-server secrets | `/mcp [--scope workspace\|service] secrets` (`{service,workspace}.mcp.secrets.{list,set,unset}`, or optional `secrets` on `{service,workspace}.mcp.{add,replace}`) stores multi-key encrypted variable maps (`secrets-<encoded-alias>.enc`, `0600` AES-256-GCM under `.secrets-key`, outside SQLite and `share`), resolving `workspace > service (non-masked) > env` across `<alias>`'s stdio `launchEnv` and `${NAME}` expansion while refusing (`403 mcp-client-protected`) model mutations on workspace-secret-holding aliases. |
| Client elicitation | Multi-turn server input uses ACPv2 `elicitation/create` and `session/resume`. |

## Inbound `/mcp` server ({§mcp-http-server})

| Route | Target binding |
|---|---|
| `/mcp` | Workspace `default` (or first unarchived), session `user` (or first model session). |
| `/mcp/<workspace>` | Named/numeric workspace (auto-created when named and absent), default session. |
| `/mcp/<workspace>/<session>` | Named/numeric workspace and session (`_plurnk` binds the runtime session). |

Exposes `mcp:///plurnk.json` tools (14 core operations, installed executors, 6 Functionality families, and `question`), static resources (`mcp:///plurnk.md`, `plurnk:///status.json`, `plurnk:///recent.json`), and resource templates (`log:///...`, `mcp:///plurnk/{tool}.json`, `workspace:///{+path}`), enforcing `Bearer` token verification when `PLURNK_AUTH_ISSUER` is configured.

## Verification

```sh
npm test -w @plurnk/plurnk-mcp
```
