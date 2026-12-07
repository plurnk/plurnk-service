# Configuring plurnk-service

## Summary

Configure the settings cascade (`.env`), model routes, persistence, permissions, skills, personas, extensions, `systemd` / `launchd` supervision, and `nginx`.

Each package's `.env.defaults` owns its declared keys. Inspect the complete catalog via `plurnk-service config defaults` or `skill://plurnk/configuration/.env.defaults`.

## Install and daemon lifecycle

```sh
npm install -g --ignore-scripts @plurnk/plurnk-service   # add --omit=optional for the lean microkernel without web UI, OTel SDK, or optional leaves
plurnk-service migrate
plurnk-service start
plurnk-service reload   # validate and hot-reload ~/.config/plurnk/.env in place
plurnk-service stop     # stop the running daemon and wait for exit
```

First start seeds `~/.config/plurnk/.env` and `AGENTS.md` once; `plurnk` autostarts this daemon when none listens (`PLURNK_CLIENT_AUTOSTART=0` disables). No model ships active — store a provider API key live via `plurnk-service config set <KEY>` (encrypted in `~/.local/state/plurnk/config-secrets.enc`) or **Plurnk Web** `/settings/models`, or [configure a model route](https://github.com/plurnk/plurnk-service/blob/main/plurnk-providers/README.md#configure-a-model) and select a catalog model via `/model` with no daemon restart.

### Background supervision (`systemd --user`, macOS `launchd`, & `nginx`)

Templates ship in `@plurnk/plurnk-service`: [`plurnk.service`](./plurnk.service) (`skill://plurnk/configuration/plurnk.service`), [`plurnk.socket`](./plurnk.socket) (`skill://plurnk/configuration/plurnk.socket`), [`plurnk.plist`](./plurnk.plist) (`skill://plurnk/configuration/plurnk.plist`), and [`plurnk.nginx.conf`](./plurnk.nginx.conf) (`skill://plurnk/configuration/plurnk.nginx.conf`). Windows is supported strictly via POSIX inside WSL2.

| Concern | Rule |
| --- | --- |
| Linux / WSL2 user unit (`~/.config/systemd/user/plurnk.service`) | Inherits `~/.config/environment.d/*.conf` (`0600`) for provider API keys without copying secrets into `~/.config/plurnk/.env`. Run `loginctl enable-linger "$USER"` to survive logout. |
| Socket activation & idle hibernation (`~/.config/systemd/user/plurnk.socket`) | Optional scale-to-zero posture on Linux: enable `plurnk.socket` (which passes `LISTEN_FDS=1` fd 3 to `plurnk.service` on first request) and set `PLURNK_SERVICE_IDLE_EXIT_SEC` (for example `300`) so the daemon checkpoints its SQLite WAL and exits `0` to `0 MB` RSS when quiescent (`GET /quiescence`), preserving pending human `review` proposals and `question` interactions across restarts. `PLURNK_SERVICE_IDLE_SCHEDULE_MODE=hold` (default) keeps the daemon resident while schedules are armed; `delegate` allows idle exit beyond `PLURNK_SERVICE_IDLE_SCHEDULE_HORIZON_SEC` while publishing `nextWakeAt`. |
| macOS `launchd` user agent (`~/Library/LaunchAgents/plurnk.plist`) | Copy `plurnk.plist` into `~/Library/LaunchAgents/` and load with `launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/plurnk.plist` (`KeepAlive.SuccessfulExit = false` restarts crashes while respecting explicit `plurnk-service stop`). Set provider keys via `plurnk-service config set <KEY>` (encrypted in `~/.local/state/plurnk/config-secrets.enc`) or `~/.config/plurnk/.env` (`0600`), as `launchd` does not source `~/.zprofile`. |
| Hot-reload vs. restart | `.env`, `.env.local`, and `--config` reload automatically at turn/model/capability/`/health` boundaries or via `plurnk-service reload` (`systemctl --user reload plurnk` / `launchctl kill SIGHUP "gui/$(id -u)/plurnk"`). Listener/storage/auth keys (`PLURNK_HOST`, `PLURNK_PORT`, `PLURNK_SERVICE_DB_PATH`, `PLURNK_SERVICE_STATE_ROOT`, `PLURNK_SERVICE_SQLITE_*`, `PLURNK_AUTH_*`) and `environment.d` require `restart`. |
| Network exposure | Set `PLURNK_HOST=0.0.0.0` on a trusted LAN; front untrusted networks with an authenticating TLS edge proxy (Caddy, `oauth2-proxy`, Cloudflare Access, Authelia, Tailscale Serve, or [`plurnk.nginx.conf`](./plurnk.nginx.conf)) and/or configure `PLURNK_AUTH_ISSUER` + `PLURNK_AUTH_CLIENT_ID` + `PLURNK_AUTH_USERS`. `/health` and `/healthz` answer `200` `{"status":"pass"}` (`503` while starting). |
| OCI / Docker container (`Dockerfile`, `docker-compose.yml`) | Run `docker compose up -d --build` (binds `127.0.0.1:1066` on the host by default, persists XDG state under `/var/lib/plurnk`, mounts project folders under `/workspaces`, sets `PLURNK_SERVICE_UPDATEABLE=0` and `PLURNK_SERVICE_ROOTS=project,plurnk,global,system`, and probes `/healthz`). Mount read-only drop-ins at `/etc/xdg/plurnk/{conf.d,mcp.d}` and pass Docker/Kubernetes secret mounts via `PLURNK_PROVIDERS_PROVIDER_<ID>_API_KEY_FILE=/run/secrets/<name>` or `plurnk-service config set <KEY>`. |
| Package managers & ACPv2 editors | Install CLI + daemon on macOS/Linux via `brew install plurnk/tap/plurnk` (`brew services start plurnk`), Arch/AUR packages (`PREFIX=/usr DESTDIR="$pkgdir"` with `PLURNK_SERVICE_UPDATEABLE=0`), or Dev Containers (`devcontainer/plurnk`). Any ACPv2 client or editor (Zed, `plurnk.nvim`, `@agentclientprotocol/sdk`) attaches directly to `http://127.0.0.1:1066/acp` (`ws://127.0.0.1:1066/acp`). |

### XDG & discovery paths

| Surface | Locations |
| --- | --- |
| User settings | `$XDG_CONFIG_HOME/plurnk/.env`, `.env.local` (`~/.config/plurnk/.env`) |
| Operating policy | `$XDG_CONFIG_HOME/plurnk/AGENTS.md` (`.local.md`), `$XDG_CONFIG_HOME/agents/AGENTS.md`, `~/.agents/AGENTS.md` |
| Database & autostart log | `$XDG_DATA_HOME/plurnk/plurnk.db` · `$XDG_STATE_HOME/plurnk/service.log` |
| Agent Skills | `.agents/skills/`, `$XDG_CONFIG_HOME/plurnk/skills/`, `$XDG_CONFIG_HOME/agents/skills/`, `~/.agents/skills/` |
| MCP servers | `.agents/mcp.json`, `$XDG_CONFIG_HOME/plurnk/mcp.json`, `$XDG_CONFIG_HOME/agents/mcp.json`, `~/.agents/mcp.json` |
| Personas | `.agents/personas/`, `$XDG_CONFIG_HOME/plurnk/personas/`, `$XDG_CONFIG_HOME/agents/personas/`, `~/.agents/personas/` |

Other agents' files (`CLAUDE.md`, `.cursor*`, `.windsurf*`, `SOUL.md`) are not read automatically; durable rules live in `AGENTS.md`, `persona://<name>/PERSONA.md`, `.agents/skills/`, and `.agents/mcp.json`.

### `plurnk-service config` commands

| Subcommand | Behavior |
| --- | --- |
| `config [--json]` | Daemon status, systemd/launchd supervision, paths, precedence, non-default overrides, and stale-file restart notice. |
| `config show [--json]` | Every resolved key, redacted effective value, and winning source layer. |
| `config set <KEY> [<VALUE>]` | Store a service-tier setting (reads `<VALUE>` from stdin when omitted; provider API keys and secrets persist AES-256-GCM encrypted in `$XDG_STATE_HOME/plurnk/config-secrets.enc` outside `plurnk.db` and apply live without restart). |
| `config unset <KEY>` | Remove a service-tier setting or encrypted secret, restoring the host baseline. |
| `config defaults` | Complete commented `.env.defaults` catalog across all installed `@plurnk/*` packages. |
| `config edit` | Open `$XDG_CONFIG_HOME/plurnk/.env` in `$VISUAL` or `$EDITOR`. |
| `config check` | Strictly validate settings, configured route credentials, env/dotenv credential conflicts, and undeclared `PLURNK_*` keys offline. |

## Precedence

Highest priority first (working-directory `.env` is never read into daemon config; pass project env via `/env import .env`):

1. Service-tier overrides (`plurnk-service config set` / `service.config.set` and encrypted `$XDG_STATE_HOME/plurnk/config-secrets.enc`, bounded by host confinement ceilings and excluding bind-time/auth keys)
2. Service CLI flags (`PLURNK_SERVICE_MAX_TURNS` → `--service-max-turns`; booleans `1`/`0`)
3. Initial shell environment
4. `--env-file` / `--env-file-if-exists` (repeatable; later wins)
5. `--config=<path>`
6. `$XDG_CONFIG_HOME/plurnk/.env.local`
7. `$XDG_CONFIG_HOME/plurnk/.env`
8. Installed `@plurnk/*` packages' `.env.defaults` floor

Host TLS CAs (`NODE_USE_SYSTEM_CA=0` opts out), `NODE_EXTRA_CA_CERTS`, and `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` apply across providers, HTTP schemes, remote MCP, and OTLP.

## Backup and restore

Use SQLite `VACUUM INTO` (safe while the daemon is running or stopped; never copy `.db` without consistent WAL handling):

```sh
(
  umask 077
  node --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    try { db.prepare("VACUUM INTO ?").run(process.argv[2]); }
    finally { db.close(); }
  ' "${XDG_DATA_HOME:-$HOME/.local/share}/plurnk/plurnk.db" "$HOME/plurnk-backup.db"
)
```

- **Restore:** `plurnk-service stop`, keep old `.db`/`-wal`/`-shm` aside together, copy the backup to a fresh path (`PLURNK_SERVICE_DB_PATH`), and start the same or newer service. Project files, `.env`, and interactive MCP OAuth grants restore/reauthorize separately; schedules rearm from the present.
- **Durability & retention:** `PLURNK_SERVICE_SQLITE_SYNCHRONOUS` defaults to `NORMAL` (`FULL` syncs every commit; see `skill://plurnk/packages/@plurnk/plurnk-service/SPEC.md`). `PLURNK_SERVICE_RETAIN_*` expires historical packet/call payloads without erasing messages, receipts, or referenced attachments. `plurnk-service share` writes diagnostic digests, not restorable backups.
- **Memory footprint:** Production installs execute compiled JavaScript under `dist/` (avoiding Node's `--conditions=plurnk-dev` TypeScript stripper overhead). Idle workspaces cool under `PLURNK_SERVICE_WORKSPACE_WARM_MS` / `PLURNK_SERVICE_WORKSPACE_WARM_MAX`, evicting transient per-workspace caches and running SQLite `PRAGMA shrink_memory`. The shipped [`plurnk.service`](./plurnk.service) unit sets `NODE_OPTIONS=--max-semi-space-size=4` and `MALLOC_ARENA_MAX=2` to prevent V8's 64-bit young-generation nursery and glibc thread arenas from over-reserving RAM across isolates; on tightly constrained or multi-tenant hosts, combine `NODE_OPTIONS="--max-old-space-size=128 --max-semi-space-size=4"` with `PLURNK_SERVICE_SQLITE_WORKER=0` (in-thread async SQLite, zero Worker V8 isolates; requires `PLURNK_SERVICE_SQLITE_READERS=0`).

## Manual and shell completions

Relative to `$(npm root -g)/@plurnk/plurnk-service`:

| Artifact | Installation |
| --- | --- |
| `dist/man/plurnk-service.1` | Copy to `~/.local/share/man/man1/` or open with `man`. |
| `dist/completions/plurnk-service.bash` | Source from `~/.bashrc`. |
| `dist/completions/_plurnk-service` | Copy to a Zsh `fpath` directory before `compinit`. |
| `dist/completions/plurnk-service.fish` | Copy to `~/.config/fish/completions/`. |

## Scope & Functionality families

| Scope | Surface |
| --- | --- |
| Daemon defaults & extensions | Environment cascade ([provider tuning](https://github.com/plurnk/plurnk-service/blob/main/plurnk-providers/README.md#configure-a-model); model reference at `skill://plurnk/configuration/models.md`). |
| Session model, effort, child model | Persisted per session via client controls (`/model`, `/effort`, `/child`). |
| Functionality (`mcp`, `skills`, `personas`, `schedule`, `members`, `env`) | Shared actions: `list`, `discover`, `add`, `replace`, `enable`, `disable`, `remove` across `service.<family>` (client-only daemon-wide overlay inherited by workspaces), `workspace.<family>`, and `session.env`. Whole definitions replace lower layers: `session` (`env`) > `workspace` > `service` > `PLURNK_<FAMILY>_<alias>` env > project `.agents/` > `$XDG_CONFIG_HOME/plurnk/` > `$XDG_CONFIG_HOME/agents/` > global `~/.agents/`. Outbound MCP supports daemon- and workspace-scoped OAuth (`{service,workspace}.mcp.oauth.{begin,complete}`) and per-server encrypted secrets (`{service,workspace}.mcp.secrets.{list,set,unset}` plus atomic `secrets` on `{service,workspace}.mcp.{add,replace}`). |
| Proposals & permissions | `PLURNK_SERVICE_PROPOSALS` (with optional per-workspace override and standing `allow_always` / `reject_always` permission rules), `PLURNK_SERVICE_EFFECT_{HOST,READ,PURE}` (`review`, `accept`, or `reject`), and `PLURNK_SERVICE_HOST_EFFECT_BURST_{MAX,WINDOW_SEC,RESET_SEC}` govern proposal review, automatic acceptance, burst suspension, and policy veto. |
| Extensions & integrations | ACP v2 `/acp` clients, `/notifications` SSE consumers, and first-party `@plurnk/*` extensions and modules compose statically ([ARCHITECTURE.md § Extensibility](https://github.com/plurnk/plurnk-service/blob/main/ARCHITECTURE.md#extensibility), `skill://plurnk/configuration/extensibility.md`). |
