# @plurnk/plurnk-service

The Plurnk daemon: persistent SQLite state, model loops, packet assembly, and operation dispatch.

- **CLI, Term & installer:** [`@plurnk/plurnk`](https://github.com/plurnk/plurnk) (`plurnk`; browser UI at `http://127.0.0.1:1066/`).
- **Configuration, supervision & backups:** [`INSTALL.md`](INSTALL.md) ([man page & completions](INSTALL.md#manual-and-shell-completions)).
- **Session card & contracts:** [`plurnk.md`](https://github.com/plurnk/plurnk-service/blob/main/plurnk-contracts/plurnk.md) · [`@plurnk/plurnk-contracts`](https://github.com/plurnk/plurnk-service/blob/main/plurnk-contracts/README.md).
- **Behavioral contract:** [`SPEC.md`](./SPEC.md).

## CLI

```sh
npm install -g --ignore-scripts @plurnk/plurnk-service
plurnk-service config set <KEY> # store an encrypted provider API key or service setting
plurnk-service start            # run the :1066 daemon (applies migrations automatically)
plurnk-service reload           # validate and hot-reload configuration
plurnk-service stop             # stop the running daemon
plurnk-service config defaults  # print the complete installed .env.defaults catalog
plurnk-service config check     # validate configuration and route credentials offline
plurnk-service usage            # inspect token and cost accounting
plurnk-service share [db] [dir] # export a consistent forensic digest
plurnk-service --help           # list all subcommands and flags
```

## Listener (`:1066`)

| Mount | Module | Surface |
| --- | --- | --- |
| `/acp` | `@plurnk/plurnk-acp` | ACPv2 JSON-RPC 2.0 over Streamable HTTP and WebSocket, plus `/acp/<workspaceId>/files` and `/acp/<workspaceId>/<sessionId>/{entry,messages}`. |
| `/mcp[/<workspace>[/<session>]]` | `@plurnk/plurnk-mcp` | Inbound MCPv2 Streamable HTTP server (tools, `skill://` SEP-2640 skills, `subscriptions/listen`) and outbound MCP host. |
| `/` | `@plurnk/plurnk-web` | Browser and PWA client mounted via `optionalDependencies` (`--omit=optional` omits). |
| `/.well-known/oauth-protected-resource` | `@plurnk/plurnk-auth` | Optional RFC 9728 resource metadata, `/auth/callback`, and JWT verification (`PLURNK_AUTH_ISSUER`). |
| `/notifications` | `@plurnk/plurnk-service` | `DaemonNotification` SSE stream with `Last-Event-ID` replay. |
| `/quiescence`, `/storage`, `/share` | `@plurnk/plurnk-service` | Authenticated read-only `GET`/`HEAD` control-plane probes and WAL-safe SQLite / `.tar.gz` digest export. |
| `/health`, `/healthz` | `@plurnk/plurnk-service` | Unauthenticated readiness probes (`200` `{"status":"pass"}` / `503`). |

## Lifecycle

| Entity | Scope |
| --- | --- |
| `Workspace` | Shared Functionality (`mcp`, `skills`, `personas`, `schedule`, `members`, `env`), capability policy, and optional `project_root`. |
| `Session` | Durable actor and log inside a workspace (`work`, `fork`, `send`, `note`). |
| `Loop` | Queued-to-terminal unit of work; turns continue until messages are answered, results observed, and held work settled. |
| `Turn` | One packet dispatch → model response → `mcp` tool lowering → sequential execution → SQLite commit (`kill` curates active log weight). |

## Observability & Forensics

- **OpenTelemetry (`@plurnk/plurnk-otel`):** `OTEL_TRACES_EXPORTER` / `OTEL_METRICS_EXPORTER` (`otlp`, `console`, `none`) and `OTEL_SERVICE_NAME` export lifecycle spans and metrics without recording prompts, file bodies, URLs, or secrets. Zero SDK load when unconfigured.
- **Forensic digests ([`@plurnk/plurnk-digest`](https://github.com/plurnk/plurnk-service/blob/main/plurnk-digest/README.md)):** Exports consistent evidence snapshots; for restorable backups, use [`VACUUM INTO`](./INSTALL.md#backup-and-restore).
