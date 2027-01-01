# @plurnk/plurnk-acp

Standard ACPv2 (`@agentclientprotocol/sdk/experimental/v2/unstable`) server module and runtime-neutral client SDK for `plurnk-service`.

## `/acp` Interface

Mounts `/acp` on the shared HTTP/WebSocket listener (`Upgrade: websocket`, `POST`/`GET`/`DELETE /acp`), plus `GET`/`HEAD`/`PUT`/`DELETE /acp/<workspaceSpecifier>/entries`, `GET`/`HEAD /acp/<workspaceId>/<sessionId>/entry`, `GET /acp/<workspaceId>/<sessionId>/messages`, and `GET`/`HEAD`/`PUT`/`DELETE /acp/<workspaceId>/files`.

- **Methods:** `initialize`, `session/new`, `session/resume`, `session/fork`, `session/rewind`, `session/list`, `session/archive`, `session/unarchive`, `session/delete`, `session/options`, `session/status`, `session/set_title`, `session/close`, `session/set_config_option`, `session/prompt`, `session/cancel`, `tool_call/cancel`, `terminal/cancel`, `auth/status`, `auth/logout`, `providers/list`, `mcp/message`, and `_plurnk/action`.
- **3-role tenancy & capability-scope narrowing:** Supports symbolic `<workspaceName>` and numeric `<workspaceId>` scopes across workspace stewards (`acp[:<ws>]`), session drivers (`session[:<ws>]`), isolated actor participants (`actor[:<ws>]` with SCIM 2.0 `acp://<id>` rosters, uniform 4-face isolation, and `targetActor`-routed elicitations), and file/entry collaborators (`files:read[:<ws>]`, `files:write[:<ws>]`).

## Event Projection

| Daemon evidence | Standard ACPv2 `SessionUpdate` |
| --- | --- |
| User message arrival | `user_message_chunk` + `cursor_update` (`before:<L>/<T>/<S>`) |
| Model reasoning | `agent_thought_chunk` |
| Model reply (`send`, `done`, `fail`) | `agent_message_chunk` + `cursor_update` (`after:<L>/<T>/<S>`) |
| Model operations (`read`, `edit`, `copy`, `move`, `kill`, `find`, `note`, `wait`, runtime tags) | `tool_call_update` (`note` uses `kind: "think"`, file edits carry `diff`, non-note `aside`s emit `plan_update`, settled calls emit `cursor_update`) |
| Rewind (`session/rewind`) | `session_rewound` (`{ cursorId }`) |
| Live `exec:///sh/<id>` streams | `terminal_update` and `terminal_output_chunk` |
| Delegated child sessions | `subagent_update` and `session_message` / `session_message_chunk` |
| Context window, spend, & loop state | `usage_update` and `state_update` (`running`, `requires_action`, `idle`) |
| Notices | `notice` (`severity: "info" \| "warning" \| "error"`) |
| Stopped-world proposals & interactions | `session/request_permission`, `elicitation/create` (`form \| url`), and `$/cancel_request` |

## Exports

The package root and `@plurnk/plurnk-acp/module` export the daemon server module; `@plurnk/plurnk-acp/client` exports the DOM-compatible, Node-free client SDK:

| Export (`@plurnk/plurnk-acp/client`) | Purpose |
| --- | --- |
| `PlurnkAcpClient`, `PlurnkClientHttpError` | Streamable HTTP and WebSocket (`?passive=1`) client with cookie affinity, bearer `onUnauthorized` refresh, typed `action(kind, params, target?)`, `readMessages`, `entryUrl`/`readEntry`/`writeEntry`/`deleteEntry`, `actors.*`, `schedule.*`, `ensureSession`, and `_plurnk_cursor` reconnect delta replay. |
| `PlurnkActorSession`, `createActorSession`, `reduceActorThreadMessages` | Multiplexed per-actor thread controller (`history`, deduplicated `send` turn correlation, per-actor `subscribe` + `targetActor` elicitation routing, and zero-churn `xyz.plurnk.service.hibernating` pause). |
| `PermissionGateController`, `ElicitationGateController` | Deduplicated gate controllers for `session/request_permission` and `elicitation/create`, auto-settling on `$/cancel_request`, `elicitation/complete`, and disconnect. |
| `MemoryAcpCookieStore`, `normalizeAcpUrl`, `toAcpWebSocketUrl`, `classifyPreFlightDisconnect` | Endpoint normalization, session-cookie affinity, and pre-flight disconnect / `401` classification. |
| `PlurnkActionMap`, `PlurnkActionName`, `PlurnkActionParams`, `PlurnkActionResult` | Typed parameter and result contracts for `_plurnk/action` and `_meta.plurnk` projections. |

See [`SPEC.md`](SPEC.md) and [`.env.defaults`](.env.defaults).
