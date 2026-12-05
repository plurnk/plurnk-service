# @plurnk/plurnk-acp

Standard ACP v2 (`@agentclientprotocol/sdk/experimental/v2/unstable`) server module for the PLURNK
daemon. It mounts `/acp` on the daemon's HTTP listener via `AcpServer`
(`@agentclientprotocol/sdk/experimental/server`), serving WebSocket and Streamable HTTP JSON-RPC 2.0
connections alongside HTTP entry and history resources under one OAuth 2.1 perimeter.

## Interface

`/acp` serves ACP v2 JSON-RPC 2.0 over WebSocket (`Upgrade: websocket`) and Streamable HTTP
(`POST /acp`, `GET /acp`, `DELETE /acp`), plus HTTP entry, history, and collaborative workspace file resources
(`GET /acp/<workspaceId>/<sessionId>/entry`, `GET /acp/<workspaceId>/<sessionId>/messages`, `GET/HEAD/PUT /acp/<workspaceId>/files`) under
{§acp-http-authorization}.

A stock `@agentclientprotocol/sdk` v2 client needs only the endpoint and, when enabled, a bearer
token:

- `session/new` creates or attaches a workspace (`cwd`) and session, returning
  `configOptions` (`model`, `thought_level`, `child`, `persona`, `mode`, plus any `<family>:<alias>` Functionality selectors), `availableCommands` (`/mcp`,
  `/skills`, `/personas`, `/members`, `/env`, `/schedule`, `/learn`, `/rollback`, `/share`, `/storage`, `/update`, plus enabled Agent Skills and MCP server prompts), and
  `_meta.plurnk`.
- `session/resume` reopens an existing conversation, replays retained conversation history (or its recent loop window when `_meta.plurnk.window` is enabled) as standard
  `session/update` notifications ({§acp-history-window}), emits the current-state
  `state_update` snapshot and `usage_update`, and re-emits any pending `session/request_permission`
  or `elicitation/create` requests ({§acp-proposal-resolve}).
- `session/options`, `session/fork`, `session/list`, `session/archive`, `session/unarchive`, `session/delete`,
  `session/status`, `session/set_title`, `session/close`, `session/set_config_option`,
  `session/prompt`, `session/cancel`, `tool_call/cancel`, `terminal/cancel`, `auth/status`,
  `providers/list`, `mcp/message`, and `_plurnk/action`
  operate directly on the daemon's `ApplicationPort` ({§acp-daemon-client}).

## Event Projection

Each attached session observes its bound session and, by default, its delegated subagent tree
({§acp-topology-scope}) through standard ACP v2 `SessionUpdate` variants:

| Daemon evidence | Standard ACP v2 `SessionUpdate` |
| --- | --- |
| User message arrival | `user_message_chunk` |
| Model reasoning (`thinking`) | `agent_thought_chunk` ({§acp-plurnk-metadata}) |
| Model reply (`send`, `done`, `fail`, body-bearing `wait`) | `agent_message_chunk` ({§acp-plurnk-metadata}) |
| Model operations (`read`, `edit`, `copy`, `move`, `kill`, `find`, `note`, runtime tags, etc.) | `tool_call_update` (`note` is `kind: "think"`, file edits carry `Diff` content, obligation discharges update the opening `toolCallId` per {§acp-plurnk-metadata}) |
| Live `exec:///sh/<id>` execution streams | `terminal_update` and `terminal_output_chunk`, linked from `tool_call_update` via `{ type: "terminal", terminalId }` ({§acp-status-descendants}) |
| Delegated child sessions | `subagent_update` and `session_message` / `session_message_chunk` ({§acp-status-descendants}) |
| Context window and spend | `usage_update` (`used`, `size`, `cost: { amount, currency: "USD" }`, {§acp-status-descendants}) |
| Loop state transitions | `state_update` (`running`, `requires_action`, `idle` with `stopReason`, {§acp-plurnk-metadata}) |
| Notices and non-conversation rows | `notice` (`severity: "info" \| "warning" \| "error"`, {§acp-plurnk-metadata}) |
| Stopped-world proposals and interactions | `session/request_permission` (`subject: { type: "command" \| "tool_call" }`) and `elicitation/create` (`mode: "form" \| "url"`) + `$/cancel_request` on multi-peer race ({§acp-proposal-resolve}) |

## Integration

`@plurnk/plurnk-acp/client` exports the runtime-neutral ACP v2 daemon client SDK and types (requiring
no Node globals, type-checked against DOM libraries under `tsconfig.browser.json`, {§acp-daemon-client});
the package root and `@plurnk/plurnk-acp/module` export the server module ({§acp-daemon-client}):

| Export (`@plurnk/plurnk-acp/client`) | Purpose |
| --- | --- |
| `PlurnkAcpClient` | Streamable HTTP and WebSocket (`?passive=1`) `/acp` client with `MemoryAcpCookieStore` affinity, dynamic bearer/header resolution and `401` `onUnauthorized` refresh, typed `action(kind, params, target?)`, `ensureSession`, `_plurnk_cursor` delta replay on reconnect, and `_plurnk_telemetry.hibernating` tracking. |
| `PermissionGateController`, `ElicitationGateController` | Deduplicated client gate handles for `session/request_permission` and `elicitation/create` (`form` / `url`), auto-settling on `$/cancel_request`, `elicitation/complete`, and disconnect ({§acp-proposal-resolve}). |
| `MemoryAcpCookieStore`, `normalizeAcpUrl`, `toAcpWebSocketUrl`, `classifyPreFlightDisconnect` | Endpoint normalization (`?passive=1`, `ws:` / `wss:`), session-cookie affinity, and pre-flight disconnect / `401` classification. |
| `PlurnkActionMap`, `PlurnkActionName`, `PlurnkActionParams`, `PlurnkActionResult` | Typed parameter and outcome contracts for every `_plurnk/action` verb alongside `_meta.plurnk` projection types. |

## Development

```sh
npm run test -w @plurnk/plurnk-acp
```
