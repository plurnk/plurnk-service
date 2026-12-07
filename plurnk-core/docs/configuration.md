# Configuration

## Summary

Environment cascade (`.env` and `conf.d/*.conf`), XDG discovery roots, workspace Functionality families, proposal policy, storage and read limits, `plurnk-service` CLI, supervision templates, and database durability.

## Precedence and reload

Higher layers override lower layers; each installed `@plurnk/*` package owns its declared keys in `skill://plurnk/configuration/.env.defaults`:

1. Service CLI flags (`PLURNK_SERVICE_MAX_TURNS` → `--service-max-turns`; booleans `1`/`0`)
2. Initial shell environment (provider API keys live here or in `~/.config/environment.d/*.conf`)
3. `--env-file` / `--env-file-if-exists` (repeatable; later wins)
4. `--config=<path>`
5. `$XDG_CONFIG_HOME/plurnk/.env.local`
6. `$XDG_CONFIG_HOME/plurnk/conf.d/*.conf` (lexicographic; later wins)
7. `$XDG_CONFIG_HOME/plurnk/.env`
8. `$XDG_CONFIG_DIRS/plurnk/conf.d/*.conf` (when `PLURNK_SERVICE_ROOTS` includes `system`)
9. Installed `@plurnk/*` packages' `.env.defaults` floor (`skill://plurnk/configuration/.env.defaults`)

- Service and workspace mutable settings (`PLURNK_SERVICE_CLIENT_CONFIG`) sit beneath CLI/shell pins and above `.env.defaults`; project and session command variables live in the `env` tool (`mcp:///plurnk/env.json`).
- `$XDG_CONFIG_HOME/plurnk/.env`, `.env.local`, `conf.d/*.conf`, `--config`, and `--env-file*` hot-reload on file change or `plurnk-service reload` (`SIGHUP`). Bind-time keys (`PLURNK_HOST`, `PLURNK_PORT`, `PLURNK_SERVICE_DB_PATH`, `PLURNK_SERVICE_STATE_ROOT`, `PLURNK_SERVICE_SQLITE_*`, `PLURNK_AUTH_*`) hold their boot values until daemon restart.
- Host TLS CAs (`NODE_USE_SYSTEM_CA`, `NODE_EXTRA_CA_CERTS`) and `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` apply across providers, HTTP schemes, remote MCP, and OTLP.

## XDG and discovery paths

`PLURNK_SERVICE_ROOTS` selects active discovery tiers (`project`, `plurnk`, `global`, and optional `system` under `$XDG_CONFIG_DIRS`):

| Surface | Locations |
| --- | --- |
| User & system settings | `$XDG_CONFIG_HOME/plurnk/.env`, `.env.local`, `$XDG_CONFIG_HOME/plurnk/conf.d/*.conf`, `$XDG_CONFIG_DIRS/plurnk/conf.d/*.conf` |
| Operating policy | `$XDG_CONFIG_HOME/plurnk/AGENTS.md` (`.local.md`), `$XDG_CONFIG_HOME/agents/AGENTS.md`, `~/.agents/AGENTS.md`, `$XDG_CONFIG_DIRS/{plurnk,agents}/AGENTS.md`, `<project>/AGENTS.md` (`.local.md`), `session://<session>/AGENTS.md` |
| Command runtime env | `<project>/.agents/.env`, `$XDG_CONFIG_HOME/plurnk/env`, `$XDG_CONFIG_HOME/agents/.env`, `~/.agents/.env`, `$XDG_CONFIG_DIRS/{plurnk/env,agents/.env}` |
| Database & autostart log | `$XDG_DATA_HOME/plurnk/plurnk.db` · `$XDG_STATE_HOME/plurnk/service.log` (`PLURNK_SERVICE_STATE_ROOT` relocates `{data,state,cache,runtime}`; `PLURNK_SERVICE_DB_PATH` overrides the database path) |
| Agent Skills | `.agents/skills/`, `$XDG_CONFIG_HOME/plurnk/skills/`, `$XDG_CONFIG_HOME/agents/skills/`, `~/.agents/skills/`, `$XDG_CONFIG_DIRS/{plurnk,agents}/skills/` |
| MCP servers | `.agents/mcp.json` (`mcp.d/*.json`), `$XDG_CONFIG_HOME/plurnk/{mcp.json,mcp.d/*.json}`, `$XDG_CONFIG_HOME/agents/{mcp.json,mcp.d/*.json}`, `~/.agents/{mcp.json,mcp.d/*.json}`, `$XDG_CONFIG_DIRS/{plurnk,agents}/{mcp.json,mcp.d/*.json}` |
| Personas | `.agents/personas/`, `$XDG_CONFIG_HOME/plurnk/personas/`, `$XDG_CONFIG_HOME/agents/personas/`, `~/.agents/personas/`, `$XDG_CONFIG_DIRS/{plurnk,agents}/personas/` |

Only `AGENTS.md` and `AGENTS.local.md` at the paths above load into `system-policy`.

## Scope, quotas, and Functionality families

| Scope | Surface |
| --- | --- |
| Model routes & generation | `PLURNK_MODEL_<alias>` route chains, `PLURNK_MODEL`, and `PLURNK_MODEL_CHILD`; session model, effort, and child model persist per session (`skill://plurnk/configuration/models.md`). |
| Workspace Functionality (`mcp`, `skills`, `personas`, `schedule`, `members`, `env`) | Operated via `mcp:///plurnk/<family>.json` tools and `mcp:///servers/<alias>`, `skill://<alias>/`, `persona://<alias>/`, `schedule:///rules/<alias>`, `members:///<glob>`, `env:///NAME`. Whole definitions override lower layers: workspace overrides > service > `PLURNK_<FAMILY>_<alias>` env > `project` > `plurnk` > `xdg-global` > `global` > `system`. |
| Command environment ceiling | Subprocesses inherit `(PLURNK_SERVICE_EXEC_ENV_INHERIT ∪ PLURNK_SERVICE_EXEC_ENV_INCLUDE) \ PLURNK_SERVICE_EXEC_ENV_EXCLUDE` (never `PLURNK_*` or provider API keys), overlaid with runtime env files, `env:///NAME`, `env://<session>/NAME`, and per-command `$PLURNK_ENV` (`mcp:///plurnk/sh.json`). |
| Read & storage budgets | `PLURNK_SERVICE_READ_MAX_TOKENS` caps single model `read` results (`413 result-exceeds-budget` when exceeded; narrow with `range` or `pattern`). `PLURNK_SERVICE_STORAGE_QUOTA_BYTES` (`PLURNK_SERVICE_STORAGE_PRESSURE`, `PLURNK_SERVICE_STORAGE_HEADROOM_BYTES`, `PLURNK_SERVICE_RETAIN_PRESSURE_TURNS`) bounds disk usage across `storage:///` and `mcp:///plurnk/storage.json`. |
| Proposals & permissions | `PLURNK_SERVICE_PROPOSALS` (with optional per-workspace override and standing `allow_always` / `reject_always` rules), `PLURNK_SERVICE_EFFECT_{HOST,READ,PURE}` (`review`, `accept`, or `reject`), and `PLURNK_SERVICE_HOST_EFFECT_BURST_{MAX,WINDOW_SEC,RESET_SEC}` govern proposal review, auto-acceptance, burst suspension, and policy veto. |
| Extensions & Watch plane | ACP v2 `/acp` clients, inbound `/mcp`, passive streams, `GET /notifications` SSE (`skill://plurnk/configuration/notifications.md`), and first-party `@plurnk/*` extensions (`skill://plurnk/configuration/extensibility.md`). |

## Daemon CLI, templates, and durability

| Surface | Behavior |
| --- | --- |
| `plurnk-service config` | Daemon status from the database lock (PID, ACP/`/health` URLs, auth posture, live model route, overrides, and `restartRequired` notices), `systemd`/`launchd` supervision state, and template paths. |
| `plurnk-service config show [--json]` | Every resolved key, redacted effective value, and winning source layer. |
| `plurnk-service config defaults` | Commented `.env.defaults` catalog across all installed `@plurnk/*` packages. |
| `plurnk-service config check` | Offline validation of settings, configured route credentials, env/dotenv credential drift, and undeclared `PLURNK_*` keys. |
| `plurnk-service migrate` / `start` / `reload` / `stop` | Schema migration, foreground daemon start, hot-reload of `.env` / `conf.d` layers, and graceful shutdown. |
| Templates | `skill://plurnk/configuration/plurnk.service` (`~/.config/systemd/user/plurnk.service`, reading `0600` `~/.config/environment.d/*.conf`), `skill://plurnk/configuration/plurnk.socket` (systemd socket activation for scale-to-zero idle hibernation via `PLURNK_SERVICE_IDLE_EXIT_SEC` and `GET /quiescence`), `skill://plurnk/configuration/plurnk.plist` (`~/Library/LaunchAgents/plurnk.plist` macOS `launchd` user agent), and `skill://plurnk/configuration/plurnk.nginx.conf` (TLS reverse proxy to `PLURNK_HOST`:`PLURNK_PORT`, composable with `PLURNK_AUTH_ISSUER`; `/health` and `/healthz` return `200` `{"status":"pass"}` when ready, `503` while starting). |
| Backup & retention | SQLite `VACUUM INTO '<backup.db>'` writes a consistent snapshot while running or stopped. `PLURNK_SERVICE_SQLITE_SYNCHRONOUS` sets WAL sync mode; `PLURNK_SERVICE_RETAIN_*` bounds historical packet, response, and stream retention while keeping messages, receipts, and referenced attachments; `plurnk-service share` exports read-only forensic digests while `plurnk.db` holds durable state. |
