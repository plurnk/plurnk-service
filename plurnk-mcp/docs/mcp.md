# mcp

An enabled MCP server is callable under its `server` name and exposes its catalog at `mcp:///<server>.md` (tool index), `mcp:///<server>/<tool>.json` (per-tool schema), `mcp:///<server>.json` (`{"tools":[...]}`), and its server definition at `mcp:///servers/<server>`. Inspect a single tool definition from `mcp:///<server>.json` via `read` with JSONPath (for example `{"path": "mcp:///files.json", "pattern": "$.tools[?(@.name==\"list_directory\")]"}`).

## discover, then add

| `mcp` (on `plurnk`) arguments | Effect |
| --- | --- |
| `{}` (or `{"query": "files", "state": "active", "limit": 20}`) | List servers (active, disabled, or `unavailable` with exact Problem and connection diagnostic), optionally filtered and paginated. |
| `{"alias": "files"}` | Inspect one server definition (read-only; `404` when absent). |
| `{"discover": true}` / `{"discover": "sqlite", "limit": 10}` / `{"discover": "https://example.com"}` | Browse or search `PLURNK_MCP_REGISTRY_URL`, or resolve hosted MCP Server Cards from a domain, AI Catalog URL, or Server Card URL, returning addable candidate definitions without persisting. |
| `{"alias": "files", "type": "stdio", "command": "npx", "args": ["-y", "@acme/mcp-files"], "cwd": "/srv/acme"}` | Save, enable, and connect a local stdio server (replaces the complete definition; also editable at `mcp:///servers/files`). |
| `{"alias": "remote", "type": "streamable-http", "url": "https://example.com/mcp", "authorization": {"type": "bearer", "token": "${MCP_TOKEN}"}}` | Save, enable, and connect a remote HTTP server (returns `202` with `state: "authorization-required"` when OAuth sign-in is required; the operator completes sign-in via `/mcp oauth <alias>` or Settings before tools activate). |
| `{"alias": "files", "enabled": false}` | Disconnect and withdraw tools (`false`) or reconnect (`true`) without deleting the definition. |
| `{"alias": "files", "remove": true}` | Remove a workspace override and restore any inherited definition (or `kill` `mcp:///servers/files`). |

## Sources, environment, and inbound work

- **Precedence**: workspace override > service > `PLURNK_MCP_<alias>` > `.agents/{mcp.json,mcp.d/*.json}` > `$XDG_CONFIG_HOME/plurnk/{mcp.json,mcp.d/*.json}` > `$XDG_CONFIG_HOME/agents/{mcp.json,mcp.d/*.json}` > `~/.agents/{mcp.json,mcp.d/*.json}` > `$XDG_CONFIG_DIRS/{plurnk,agents}/{mcp.json,mcp.d/*.json}` (within a tier, lexicographic `mcp.d/*.json` drop-ins sit beneath `mcp.json`).
- **Environment, `${NAME}` expansion, & client secrets**: stdio servers inherit non-`PLURNK_*`/non-provider host variables plus service and workspace `env` entries (omit optional runtime variables from `env`; `disable` then `enable` restarts with updated `env`). Definitions expand `${NAME}` (including `PLURNK_WORKSPACE`, `PLURNK_SESSION`, `PLURNK_PROJECT_ROOT`, `PLURNK_STATE_DIR`, or runtime variables like `"env": {"ACME_TOKEN": "${ACME_TOKEN}"}`) in `args`, `env`, `cwd`, `headers`, and `authorization` and fail launch when `${NAME}` is unset. Per-server client secrets (`/mcp secrets` or Settings) are client-only: adding a workspace override over a `service`/`host` alias detaches `service` secrets and uses regular `env` (`"remove": true` restores the inherited server), whereas an alias holding workspace client secrets refuses model mutations (`403 mcp-client-protected`; use a distinct workspace alias).
- **Inbound work, events, & declarative skills**: `PLURNK_MCP_<alias>_WORKSPACE` / `plurnkWorkspace` and `PLURNK_MCP_<alias>_SESSION` / `plurnkSession` route inbound `sampling/createMessage` requests to `<server>:///messages/<id>` (answered with `done` or `fail`). Reading `<server>:///resources/<uri>` opens a subscription stream that wakes the session on `notifications/resources/updated`; `<server>:///events/<name>` streams NDJSON event occurrences. `PLURNK_MCP_<alias>_SKILLS` or `plurnkSkills` (explicit skill-name array such as `["example-skill"]` or object mapping skill names to optional 64-character lowercase hex `sha256` pins) projects declared remote Agent Skills into `skill://<name>/SKILL.md`.
