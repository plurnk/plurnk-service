# Configuring plurnk-service

Each `@plurnk/*` package declares its settings in `.env.defaults`; print the complete installed catalog with `plurnk-service config defaults`.

## Install and daemon lifecycle

```sh
npm install -g --ignore-scripts @plurnk/plurnk-service   # add --omit=optional to omit plurnk-web, OTel SDK, and optional leaves
plurnk-service config set <KEY>   # store an encrypted provider API key or service setting
plurnk-service start              # run the :1066 daemon (applies SQLite migrations automatically)
plurnk-service reload             # validate and hot-reload operator .env files in place
plurnk-service stop               # stop the running daemon and wait for exit
```

First start seeds `~/.config/plurnk/.env` and `AGENTS.md` once; `plurnk` autostarts the daemon on demand (`PLURNK_CLIENT_AUTOSTART=0` disables). No model ships active — store a provider API key via `plurnk-service config set <KEY>` (encrypted in `$XDG_STATE_HOME/plurnk/config-secrets.enc`) or **Plurnk Web** `/settings/models`, or [configure a model route](https://github.com/plurnk/plurnk-service/blob/main/plurnk-providers/README.md#configure-a-model) and select a model with `/model`.

### Background supervision (`systemd --user`, macOS `launchd`, & `nginx`)

Templates ship in `@plurnk/plurnk-service` (`plurnk-service config` prints their installed paths): [`plurnk.service`](./plurnk.service), [`plurnk.socket`](./plurnk.socket), [`plurnk.plist`](./plurnk.plist), and [`plurnk.nginx.conf`](./plurnk.nginx.conf). Windows runs via POSIX inside WSL2.

| Concern | Rule |
| --- | --- |
| Linux / WSL2 user unit (`~/.config/systemd/user/plurnk.service`) | Inherits `0600` `~/.config/environment.d/*.conf` or uses encrypted `config-secrets.enc`. Run `loginctl enable-linger "$USER"` to survive logout. |
| Socket activation & idle exit (`~/.config/systemd/user/plurnk.socket`) | Enable `plurnk.socket` (`LISTEN_FDS=1` fd 3) and set `PLURNK_SERVICE_IDLE_EXIT_SEC` (e.g. `300`) to checkpoint WAL and exit `0` when quiescent (`GET /quiescence`); pending `review` proposals and `question` gates persist. `PLURNK_SERVICE_IDLE_SCHEDULE_MODE=hold` keeps the daemon resident for armed schedules (`delegate` exits beyond `PLURNK_SERVICE_IDLE_SCHEDULE_HORIZON_SEC` and publishes `nextWakeAt`). |
| macOS `launchd` user agent (`~/Library/LaunchAgents/plurnk.plist`) | Copy `plurnk.plist` to `~/Library/LaunchAgents/` and load with `launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/plurnk.plist`. Store API keys via `plurnk-service config set <KEY>`, as `launchd` does not read `~/.zprofile`. |
| Hot-reload vs. restart | `.env`, `.env.local`, `conf.d`, and `--config` reload automatically at turn/capability/`/health` boundaries or via `plurnk-service reload` (`SIGHUP`). Bind-time and storage keys (`PLURNK_HOST`, `PLURNK_PORT`, `PLURNK_SOCKET`, `PLURNK_SERVICE_DB_PATH`, `PLURNK_SERVICE_STATE_ROOT`, `PLURNK_SERVICE_AUTO_VACUUM`, `PLURNK_SERVICE_EXTENSIONS`, `PLURNK_SERVICE_SQLITE_*`, `PLURNK_AUTH_*`) require `restart`. |
| Network & Unix socket exposure | Bind a local proxy socket with `PLURNK_SOCKET=/path/to/plurnk.sock`, or set `PLURNK_HOST=0.0.0.0` on a trusted LAN. Front untrusted networks with a TLS authenticating proxy (Caddy, `oauth2-proxy`, Cloudflare Access, Authelia, Tailscale Serve, or [`plurnk.nginx.conf`](./plurnk.nginx.conf)) and/or `PLURNK_AUTH_ISSUER` + `PLURNK_AUTH_CLIENT_ID` + `PLURNK_AUTH_USERS`. `/health` returns `200` `{"status":"pass"}` (`503` while starting). |
| Low-memory hosts | `plurnk.service` sets `NODE_OPTIONS=--max-semi-space-size=4` and `MALLOC_ARENA_MAX=2`; idle workspaces cool under `PLURNK_SERVICE_WORKSPACE_WARM_{MS,MAX}`. On tightly constrained hosts, add `--max-old-space-size=128` and `PLURNK_SERVICE_SQLITE_WORKER=0` (requires `PLURNK_SERVICE_SQLITE_READERS=0`). |
| OCI / Docker (`Dockerfile`, `docker-compose.yml`) | `docker compose up -d` runs `ghcr.io/plurnk/plurnk-service:14` (`--build` builds locally), binds `127.0.0.1:1066`, persists state under `/var/lib/plurnk`, mounts projects under `/workspaces`, and sets `PLURNK_SERVICE_UPDATEABLE=0` and `PLURNK_SERVICE_ROOTS=project,plurnk,global,system`. Mount drop-ins at `/etc/xdg/plurnk/{conf.d,mcp.d}` and pass secrets via `PLURNK_PROVIDERS_PROVIDER_<ID>_API_KEY_FILE=/run/secrets/<name>` or `plurnk-service config set <KEY>`. |
| Package managers & ACPv2 clients | Install via `brew install plurnk/tap/plurnk` (`brew services start plurnk`), Arch/AUR (`PREFIX=/usr DESTDIR="$pkgdir"`), or Dev Containers (`ghcr.io/plurnk/devcontainer-features/plurnk:14`). Any ACPv2 client or editor (Zed, `@agentclientprotocol/sdk`, or `plurnk acp` over `stdio`) connects to `/acp`. |

### Cluster orchestrators (Kubernetes, Nomad, Swarm)

`ghcr.io/plurnk/plurnk-service` publishes multi-arch (`linux/amd64`, `linux/arm64`) OCI images speaking standard HTTP/WebSocket probes without a bespoke Helm chart:

| Concern | Requirement |
| --- | --- |
| Single-writer SQLite WAL | Run one exclusive writer per `plurnk.db`: use a `StatefulSet` with `replicas: 1` (or a `Deployment` with `strategy.type: Recreate`) backed by `ReadWriteOnce` block/NVMe storage mounted at `/var/lib/plurnk`. Never use `RollingUpdate` writer overlap or share one `plurnk.db` across pods over `ReadWriteMany` NFS/SMB. |
| Probes & graceful WAL shutdown | Point startup/readiness probes at unauthenticated `GET /health` (`200` `{"status":"pass"}`, `503` while starting) and optional drain checks at authenticated `GET /quiescence`. Set `terminationGracePeriodSeconds` strictly above `PLURNK_SERVICE_STOP_TIMEOUT_MS` (default `30000` ms, e.g. `45` seconds) so active turns park and the final SQLite WAL `TRUNCATE` checkpoint finishes before `SIGKILL`. |
| Horizontal scale | Scale horizontally by sharding workspaces or tenants across independent `plurnk-service` pods (each owning its own `ReadWriteOnce` `plurnk.db`), federated across pods and gateways over `/acp`, `/mcp`, and `GET /notifications`. |

### XDG & discovery paths

| Surface | Locations |
| --- | --- |
| User & system settings | `$XDG_CONFIG_HOME/plurnk/{.env,.env.local,conf.d/*.{conf,env}}`, `$XDG_CONFIG_DIRS/plurnk/conf.d/*.{conf,env}` |
| Operating policy | `$XDG_CONFIG_HOME/plurnk/AGENTS{.md,.local.md}`, `$XDG_CONFIG_HOME/agents/AGENTS{.md,.local.md}`, `~/.agents/AGENTS{.md,.local.md}` |
| Database, secrets & log | `$XDG_DATA_HOME/plurnk/plurnk.db` · `$XDG_STATE_HOME/plurnk/{config-secrets.enc,service.log}` · `$XDG_CACHE_HOME/plurnk/{models.db,host.db}` |
| Agent Skills | `.agents/skills/`, `$XDG_CONFIG_HOME/plurnk/skills/`, `$XDG_CONFIG_HOME/agents/skills/`, `~/.agents/skills/` |
| MCP servers | `{.agents,$XDG_CONFIG_HOME/plurnk,$XDG_CONFIG_HOME/agents,~/.agents}/{mcp.json,mcp.d/*.json}` (plus `$XDG_CONFIG_DIRS/{plurnk,agents}/` when `system` root is enabled) |
| Personas | `.agents/personas/`, `$XDG_CONFIG_HOME/plurnk/personas/`, `$XDG_CONFIG_HOME/agents/personas/`, `~/.agents/personas/` |

Single-vendor files (`CLAUDE.md`, `.cursor*`, `.windsurf*`, `SOUL.md`) are ignored.

### `plurnk-service config` commands

| Subcommand | Behavior |
| --- | --- |
| `config [--json]` | Daemon status, systemd/launchd supervision, paths, active layers, redacted overrides, and pending restart notices. |
| `config show [--json]` | Every resolved key, redacted effective value, and winning source layer. |
| `config set <KEY> [<VALUE>]` | Store a service-tier setting (reads `<VALUE>` from stdin if omitted; secrets persist AES-256-GCM encrypted in `$XDG_STATE_HOME/plurnk/config-secrets.enc` outside `plurnk.db` and apply live). |
| `config unset <KEY>` | Remove a service-tier setting or encrypted secret, restoring the host baseline. |
| `config defaults` | Complete commented `.env.defaults` catalog across all installed `@plurnk/*` packages. |
| `config edit` | Open `$XDG_CONFIG_HOME/plurnk/.env` in `$VISUAL` or `$EDITOR`. |
| `config check` | Validate settings, route credentials, env/dotenv credential drift, and undeclared `PLURNK_*` keys offline. |

## Precedence

Highest priority first (working-directory `.env` is never read; import project env variables explicitly via `/env import .env`):

1. Service-tier overrides (`plurnk-service config set` and encrypted `$XDG_STATE_HOME/plurnk/config-secrets.enc`, bounded by host confinement ceilings and excluding bind-time/auth keys)
2. CLI flags (`PLURNK_SERVICE_MAX_TURNS` → `--service-max-turns`; `--host`, `--port`, `--socket`)
3. Initial process environment
4. `--env-file` / `--env-file-if-exists` (repeatable; later wins)
5. `--config=<path>`
6. `$XDG_CONFIG_HOME/plurnk/.env.local`
7. `$XDG_CONFIG_HOME/plurnk/.env`
8. Drop-in files (`$XDG_CONFIG_HOME/plurnk/conf.d/*.{conf,env}` above `$XDG_CONFIG_DIRS/plurnk/conf.d/*.{conf,env}`, lexical order)
9. Installed `@plurnk/*` packages' `.env.defaults` floor

Host TLS CAs (`NODE_USE_SYSTEM_CA=0` opts out), `NODE_EXTRA_CA_CERTS`, and `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` apply across providers, HTTP schemes, remote MCP, and OTLP.

## Backup and restore

Snapshot `plurnk.db` safely while running or stopped using `plurnk-service backup` (which performs an atomic `0600` SQLite `VACUUM INTO` snapshot plus `PRAGMA quick_check` verification; never copy `.db` directly without WAL handling):

```sh
plurnk-service backup ~/plurnk-backup.db   # or: plurnk daemon backup ~/plurnk-backup.db (--force overwrites, --json emits JSON)
```

- **Restore:** `plurnk-service stop`, move the old `.db`, `-wal`, and `-shm` files aside together, place the backup at `PLURNK_SERVICE_DB_PATH`, and start the same or newer version. Project files, `.env`, `config-secrets.enc` (and `.config-key`), and encrypted MCP secrets/OAuth grants live outside `plurnk.db` and back up separately; armed schedules rearm from the present.
- **Durability, vacuum & retention:** `PLURNK_SERVICE_SQLITE_SYNCHRONOUS` defaults to `NORMAL` (`FULL` syncs every commit); `PLURNK_SERVICE_AUTO_VACUUM` defaults to `incremental` (`none` keeps freed pages in-file; changes rewrite the DB on next start). `PLURNK_SERVICE_RETAIN_*` expires old packet/call/stream payloads while preserving messages, receipts, and accounting. `plurnk-service share` exports diagnostic digests, not restorable backups.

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
| Daemon defaults & routes | Environment cascade and [provider tuning](https://github.com/plurnk/plurnk-service/blob/main/plurnk-providers/README.md#configure-a-model). |
| Session model, effort, child model | Persisted per session (`/model`, `/effort`, `/child`). |
| Functionality (`mcp`, `skills`, `personas`, `schedule`, `members`, `env`) | Managed at service, workspace, and session (`env`) scopes (`list`, `discover`, `add`, `replace`, `enable`, `disable`, `remove`). Whole definitions override lower layers: `session` (`env`) > `workspace` > `service` > `PLURNK_<FAMILY>_<alias>` env > project `.agents/` > `$XDG_CONFIG_HOME/plurnk/` > `$XDG_CONFIG_HOME/agents/` > `~/.agents/` > `$XDG_CONFIG_DIRS/`. Outbound MCP supports interactive OAuth and encrypted per-server secrets at both service and workspace scope. |
| Proposals & permissions | `PLURNK_SERVICE_PROPOSALS` (plus per-workspace policy and standing `allow_always` / `reject_always` rules), `PLURNK_SERVICE_EFFECT_{HOST,READ,PURE}`, and `PLURNK_SERVICE_HOST_EFFECT_BURST_{MAX,WINDOW_SEC,RESET_SEC}`. |
| Extensions & integrations | ACPv2 `/acp` clients, `/mcp` hosts, `/notifications` SSE consumers, first-party `@plurnk/*` extensions/modules, and operator-authorized third-party extension packages listed in host-only `PLURNK_SERVICE_EXTENSIONS` ([ARCHITECTURE.md § Extensibility](https://github.com/plurnk/plurnk-service/blob/main/ARCHITECTURE.md#extensibility)). |
