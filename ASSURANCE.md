# Operator Assurance Map and Shared Responsibility

Plurnk (`@plurnk/plurnk-service`) enforces application-level admission, capability, and provenance controls inside a single POSIX user account. This guide maps security, privacy, and resilience controls to their specification authorities and operator responsibilities. See [`SECURITY.md`](./SECURITY.md) for vulnerability disclosure and [`ARCHITECTURE.md`](./ARCHITECTURE.md) for system boundaries.

## Scope, trust planes, and non-claims

Plurnk separates host compute isolation, VM capability authorization, and principal identity & outbound delegation across three orthogonal planes while keeping the unauthenticated solo-developer loopback install completely unencumbered:

| Plane | Unit | Mechanism & boundary |
| --- | --- | --- |
| **1. Compute sandbox boundary** | `1 daemon = 1 OS UID / container` | Admitted local subprocess runtimes (`sh`, `python3`, `js`) and MCP `stdio` servers execute under the daemon's POSIX user and inherit its host filesystem and network reach ({§execution-output-identity}, {§mcp-module}). Untrusted multi-tenant compute isolation requires separate OS users, containers, VMs, or `systemd` sandboxes per trust domain — or disabling local host execution (`PLURNK_EXECS_ONLY=`, `PLURNK_MCP_WORKSPACE_TRANSPORTS=streamable-http`). |
| **2. Capability authorization horizon** | `Principal ⊓ Workspace ⊓ Session` | Within one daemon's credential and workload authorities ({§credential-authority}, {§workload-identity}), OAuth 2.1 / OIDC and Workload Authorization Grant (`oauth-wag+jwt` → `at+jwt`) bearer scopes (`acp[:<wsId>]`, `session[:<wsId>]`, `files:read[:<wsId>]`, `files:write[:<wsId>]`, `exec[:<rt>]`, `mcp[:<server>[:<tool>]]`, `net[:read]`) narrow principal, session, and workspace-standing approval reach ({§acp-http-authorization}, {§session-capability-scope}, {§acp-session-owner}, {§auth-wag}). |
| **3. Principal identity & outbound delegation** | `Verified subject` (`sub`, `agent/<id>`, or solo `acp://operator`) | When `PLURNK_AUTH_ISSUER` and `PLURNK_AUTH_WAG_ISSUERS` are empty (`seam.credentials.face() === null`), loopback connections admit directly as `acp://operator` with zero authentication ceremony. When `seam.credentials.face() !== null`, zero ambient human authority crosses principals: prompts, attributed proposal approvals, and user-delegated outbound MCP grants (`workspace.mcp.oauth`, Enterprise-Managed Authorization) isolate strictly per verified `subject`, while unattended background schedules execute without inheriting human assertions ({§credential-authority}, {§oauth-continuation}). |

- **Not an OS sandbox or container runtime.** Application capability scopes gate which workspaces, files, tools, and runtimes a principal or session may invoke, not what an already-admitted host subprocess can touch at the kernel level.
- **Not a compliance attestation.** Maps technical controls to specification tags and deterministic verification gates ({§lint-gate}), not SOC 2, ISO 27001, or HIPAA certification.

## Deployment data flow and trust boundaries

```mermaid
flowchart LR
    subgraph ClientBoundary["Client Boundary"]
        Client["ACP v2 · Web · /mcp · SSE Clients<br/>(CLI / Term / Browser / IDE / MCP Host)"]
    end

    subgraph DaemonBoundary["Plurnk Daemon Process (OS User Boundary)"]
        Listener["HTTP / WS Listener (:1066)<br/>{§http-host}"]
        Auth["Origin Guard & Optional OIDC Verifier<br/>{§credential-authority} {§auth-oauth}"]
        Faces["Faces: /acp · /mcp · / · /notifications<br/>{§acp-daemon-client} {§mcp-http-server} {§notifications}"]
        Coordinator["Proposal & Owner Gate<br/>{§proposal} {§session-ownership}"]
        Engine["Core Engine & SQLite WAL<br/>{§db-durability} {§content-store}"]
    end

    subgraph LocalHost["Host & Subprocess Boundary"]
        FS["Project Files & XDG State<br/>{§membership} {§host-path-layout}"]
        Exec["Local Runtimes (sh / python3 / js)<br/>{§exec-target-routing} {§exec-lifetime}"]
        MCPStdio["MCP stdio<br/>{§mcp-transports}"]
    end

    subgraph ExternalNetwork["External Network Boundary"]
        Providers["Model Providers (HTTPS)<br/>{§provider-interface}"]
        RemoteHTTP["Outbound HTTP / Remote MCP / OTel<br/>{§http-lifecycle} {§http-host-policy} {§otel-module}"]
    end

    Client <-->|"Loopback / proxy / OIDC Bearer"| Listener
    Listener --> Auth
    Listener --> Faces
    Faces --> Coordinator
    Coordinator --> Engine
    Engine <--> FS
    Coordinator -->|"Admitted host/read/pure"| Exec
    Engine --> MCPStdio
    Engine -->|"Sanitized env, API key"| Providers
    Coordinator -->|"Host policy & DNS SSRF guard"| RemoteHTTP
```

## Control map

| Domain | Control | Specification authority | Primary operator knobs |
| --- | --- | --- | --- |
| **Listener & authentication** | Loopback bind (`127.0.0.1`), empty CORS allowlists by default, and browser origin / CSWSH / DNS-rebinding guards. Optional OIDC / OAuth 2.1 and Workload Authorization Grant (WAG) JWT verification with RFC 9728 / JWKS discovery, workspace/session capability scopes, outbound `oauth-wag+jwt` workload assertions, and `PLURNK_AUTH_DELEGATES` actor attribution without `acp://operator` spoofing. | {§http-host}, {§credential-authority}, {§workload-identity}, {§acp-http-authorization}, {§session-capability-scope}, {§auth-oauth}, {§auth-configuration}, {§auth-wag} | `PLURNK_HOST`, `PLURNK_PORT`, `PLURNK_SOCKET`, `PLURNK_AUTH_ISSUER`, `PLURNK_AUTH_CLIENT_ID`, `PLURNK_AUTH_AUDIENCE`, `PLURNK_AUTH_SCOPES`, `PLURNK_AUTH_USERS`, `PLURNK_AUTH_WORKLOADS`, `PLURNK_AUTH_DELEGATES`, `PLURNK_AUTH_WAG_ISSUER`, `PLURNK_AUTH_WAG_ISSUERS`, `PLURNK_AUTH_WAG_TTL_SECONDS`, `PLURNK_ACP_ALLOW_ORIGIN`, `PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN` |
| **Extension & source containment** | Extensions and modules load strictly from `@plurnk/plurnk-service`'s installed package graph. Project and XDG roots contribute static definitions only (`skills/`, `personas/`, `mcp.json`, `mcp.d/*.json`) under `realpath` containment, bounded by project-root and skill-source ceilings. | {§extension-discovery}, {§core-extension-composition}, {§skills-module}, {§skills-sources}, {§persona-discovery}, {§operator-config-workspace-settings} | `PLURNK_SERVICE_ROOTS`, `PLURNK_SERVICE_PROJECT_ROOT_BASE`, `PLURNK_SKILLS_WORKSPACE_SOURCES`, `PLURNK_SKILLS_PUBLIC_ONLY` |
| **Proposal & session-owner gate** | Effect-class gating (`host`, `read`, `pure`) through workspace proposal policy, standing rules, and durable session-owner review/questions. Host ceilings (`GIT_ALLOWED`, `MEMBERS_AUTO_ADD`, `FILE_CREATE_SCOPE`, `MAX_COMMANDS`, `MAX_TURNS`, `HOST_EFFECT_BURST_MAX`) narrow only, never widen. | {§proposal-and-model-contracts}, {§operator-config-workspace-settings}, {§proposal}, {§proposal-disposition}, {§session-ownership}, {§question-tool} | `PLURNK_SERVICE_PROPOSALS`, `PLURNK_SERVICE_EFFECT_HOST`, `PLURNK_SERVICE_EFFECT_READ`, `PLURNK_SERVICE_EFFECT_PURE`, `PLURNK_SERVICE_PROPOSAL_TIMEOUT_MS`, `PLURNK_SERVICE_HOST_EFFECT_BURST_MAX` |
| **Subprocess & environment hygiene** | `PLURNK_EXECS_ONLY` and `PLURNK_EXECS_<TAG>=0` gate subprocess runtimes (`PLURNK_EXECS_ONLY=` disables all local executors). Child processes and MCP `stdio` servers receive scrubbed environments (`PLURNK_*` and provider keys stripped), `0700`/`0600` scratch files, and `SIGTERM` → `SIGKILL` deadlines. | {§core-extension-composition}, {§execution-output-identity}, {§host-path-layout}, {§exec-target-routing}, {§exec-lifetime}, {§executor-policy} | `PLURNK_EXECS_ONLY`, `PLURNK_SERVICE_EXEC_ENV_INHERIT`, `PLURNK_SERVICE_EXEC_ENV_EXCLUDE`, `PLURNK_SERVICE_EXEC_CONCURRENCY`, `PLURNK_SERVICE_EXEC_KILL_GRACE_MS`, `PLURNK_SERVICE_EXEC_SCRATCH` |
| **Filesystem, workspace horizon & Git** | Working-directory `.env` files are ignored, and model turns stay confined to their workspace horizon. `PLURNK_SERVICE_PROJECT_ROOT_BASE` jails project roots, membership globs, `/acp/<workspaceId>/files` transfers, and Git discovery via `realpath`; `edit` checks membership and revision; Git runs without hooks or filters. | {§workspace-horizon}, {§workspace-files}, {§operator-config-precedence}, {§operator-config-workspace-settings}, {§membership}, {§membership-auto-add}, {§fs-write-surface}, {§file-snapshot-revision} | `PLURNK_SERVICE_PROJECT_ROOT_BASE`, `PLURNK_SERVICE_GIT_ALLOWED`, `PLURNK_MEMBERS_AUTO_ADD`, `PLURNK_SERVICE_FILE_CREATE_SCOPE`, `PLURNK_SERVICE_FILE_MATERIALIZE_MAX_BYTES` |
| **Outbound HTTP & SSRF policy** | `PLURNK_SCHEMES_HTTP_ENABLED=0` omits `http(s)://` and `ws(s)://`. When enabled, `PLURNK_SCHEMES_HTTP_HOSTS` filters every hop, cross-origin redirects strip credentials, `PLURNK_SCHEMES_HTTP_PUBLIC_ONLY=1` blocks loopback/private/link-local IPs via pre-connect DNS checks, and mutating requests gate as `host` effects. | {§scheme-address}, {§http-lifecycle}, {§http-host-policy}, {§http-manifest} | `PLURNK_SCHEMES_HTTP_ENABLED`, `PLURNK_SCHEMES_HTTP_HOSTS`, `PLURNK_SCHEMES_HTTP_PUBLIC_ONLY`, `PLURNK_SCHEMES_HTTP_FETCH_TIMEOUT_MS`, `PLURNK_SCHEMES_HTTP_REDIRECTS` |
| **MCP, notifications & telemetry** | `PLURNK_MCP_WORKSPACE_TRANSPORTS` and `PLURNK_MCP_PUBLIC_ONLY=1` restrict workspace MCP transports and OAuth hops; MCP OAuth grants and secrets persist AES-256-GCM encrypted outside SQLite; `/mcp` and `/notifications` enforce origin, bearer, tenant-scope, and replay bounds; OpenTelemetry stays dormant unless `OTEL_*` is set. | {§mcp-transports}, {§mcp-configuration}, {§mcp-module}, {§mcp-http-server}, {§oauth-continuation}, {§notifications}, {§http-host}, {§otel-module} | `PLURNK_MCP_WORKSPACE_TRANSPORTS`, `PLURNK_MCP_PUBLIC_ONLY`, `PLURNK_SERVICE_NOTIFICATIONS_HEARTBEAT_MS`, `PLURNK_SERVICE_NOTIFICATIONS_BUFFER`, `PLURNK_SERVICE_NOTIFICATIONS_SESSIONS`, `PLURNK_SERVICE_NOTIFICATIONS_EXCERPT_CHARS`, `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER` |
| **Persistence, quotas, retention & digests** | SQLite WAL runs with `STRICT` tables, foreign keys, `defensive` mode, and an exclusive lockfile. SHA-256 content store and segmented streams enforce `PLURNK_SERVICE_RETAIN_*` bounds and `507` storage quotas while exempting reclamation verbs. `plurnk-service share` exports unredacted `VACUUM INTO` digests. | {§db-durability}, {§db-migrations}, {§content-store}, {§storage-quota}, {§session-causal-admission}, {§share}, {§share-packet-names} | `PLURNK_SERVICE_STATE_ROOT`, `PLURNK_SERVICE_DB_PATH`, `PLURNK_SERVICE_SQLITE_SYNCHRONOUS`, `PLURNK_SERVICE_STORAGE_QUOTA_BYTES`, `PLURNK_SERVICE_STORAGE_PRESSURE`, `PLURNK_SERVICE_STORAGE_QUOTA_SCOPE`, `PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES`, `PLURNK_SERVICE_RETAIN_*`, `PLURNK_SERVICE_AUTO_VACUUM` |

## Operator hardening checklist

1. **Keep credentials out of `.env` and `plurnk.db`.** Store provider API keys encrypted via `plurnk-service config set <KEY>` (`$XDG_STATE_HOME/plurnk/config-secrets.enc`), in the login shell, or via `0600` `~/.config/environment.d/*.conf` / systemd `LoadCredential=` ({§operator-config-precedence}).
2. **Terminate TLS and authenticate before network exposure.** Keep `PLURNK_HOST=127.0.0.1` behind an authenticating TLS reverse proxy (Caddy, `oauth2-proxy`, Cloudflare Access, Authelia, Tailscale Serve, or `plurnk.nginx.conf`) and/or enable OIDC (`PLURNK_AUTH_ISSUER`, `PLURNK_AUTH_CLIENT_ID`, `PLURNK_AUTH_USERS`) ({§acp-http-authorization}, {§auth-configuration}).
3. **Set explicit proposal and runtime posture for unattended workloads.** Configure `PLURNK_SERVICE_PROPOSALS`, `PLURNK_SERVICE_EFFECT_HOST`, `PLURNK_EXECS_ONLY`, and `PLURNK_SCHEMES_HTTP_ENABLED` before autonomous or scheduled runs ({§proposal-and-model-contracts}, {§proposal-disposition}, {§executor-policy}).
4. **Confine multi-user or hosted deployments.** Combine `PLURNK_SERVICE_PROJECT_ROOT_BASE=/srv/tenants` (or `none`), `PLURNK_EXECS_ONLY=`, `PLURNK_PROVIDERS_PUBLIC_ONLY=1`, `PLURNK_PROVIDERS_HTTPS_ONLY=1`, `PLURNK_MCP_WORKSPACE_TRANSPORTS=streamable-http`, `PLURNK_MCP_PUBLIC_ONLY=1`, `PLURNK_SCHEMES_HTTP_PUBLIC_ONLY=1`, `PLURNK_SKILLS_WORKSPACE_SOURCES=mcp,git,local`, `PLURNK_SKILLS_PUBLIC_ONLY=1`, `PLURNK_SERVICE_FILE_CREATE_SCOPE=root`, and `PLURNK_MEMBERS_AUTO_ADD=0` ({§operator-config-workspace-settings}, {§provider-configuration}, {§mcp-configuration}, {§http-host-policy}, {§skills-module}, {§persona-discovery}, {§membership-auto-add}).
5. **Bound compute, disk, and retention.** Set `PLURNK_SERVICE_LOOP_TIMEOUT_MS`, `PLURNK_SERVICE_MAX_TURNS`, `PLURNK_SERVICE_EXEC_CONCURRENCY`, `PLURNK_SERVICE_STORAGE_QUOTA_BYTES`, and `PLURNK_SERVICE_RETAIN_*` ({§storage-quota}, {§content-store}).
6. **Validate offline before deployment.** Run `plurnk-service config check` to verify settings and route credentials without opening a listener or database ({§operator-config-precedence}).

## Supply chain and release integrity

- **Single lockfile & script lockdown:** One root `package-lock.json` validated under `npm ls --all`, with third-party lifecycle scripts denied by default (`allowScripts` in `package.json`, {§native-source-toolchain}).
- **Moderate-floor advisory gate:** `prepublishOnly` and `release:gate` enforce `npm audit --audit-level=moderate` and `npm run deps:check` ({§bundled-set}, {§package-release-contract}).
- **Clean-worktree drill, zero-secret CI & local-only signed CD:** Releases build and gate in a throwaway worktree (`scripts/drill.mjs`), checking TypeScript, `oxlint`, `publint`, `@arethetypeswrong/cli`, stripped `plurnk-dev` conditions, declarative protocol registry manifests ([`server.json`](./server.json), [`agent.json`](./agent.json)), RFC 9116 [`/.well-known/security.txt`](./.well-known/security.txt) validity, and first-party CLI/Web conformance before signed tag publication ({§lint-gate}, {§package-release-contract}, {§release-finalization}, {§acp-first-party-client-conformance}). Hosted GitHub Actions workflows run strictly under `permissions: { contents: read }` with SHA-pinned actions and zero stored secrets; all GPG signing, npm publication, GHCR OCI pushing, and downstream `homebrew-tap` / `plurnk-omarchy` recipe updates execute exclusively on the operator workstation.

## Known limits and compensating controls

| Architectural limit | Why it exists | Compensating operator control |
| --- | --- | --- |
| Admitted subprocesses and MCP `stdio` servers share the daemon's OS user and network reach | Runs native developer toolchains without mandatory containerization overhead. | Run inside a dedicated OS user, container, VM, or hardened `systemd` unit (`ProtectSystem=strict`, `PrivateTmp=yes`, `ReadWritePaths=`), restrict `PLURNK_EXECS_ONLY`, or keep `PLURNK_SERVICE_EFFECT_HOST=review` / `reject`. |
| Ephemeral in-flight MCP input/OAuth handshakes and live streams reset on restart, while proposals, `question` gates, and encrypted secrets persist | Keeps bearer credentials out of SQLite while preserving durable session gates and AES-256-GCM encrypted stores (`config-secrets.enc`, MCP secrets, and `.oauth-key` grants) across restarts ({§oauth-continuation}, {§session-ownership}, {§session-causal-admission}). | Keep `$XDG_STATE_HOME/plurnk` on `0700` storage; rotating or deleting key files fails closed. |
| Provider prompts and tool outputs leave the host to the selected model provider | Inference transmits assembled packets to the configured provider ({§provider-interface}). | Use self-hosted or contracted endpoints (`PLURNK_MODEL_<alias>`), exclude sensitive files (`!glob`, {§membership}), and strip subprocess env (`PLURNK_SERVICE_EXEC_ENV_EXCLUDE`, {§execution-output-identity}). |
| `plurnk.db` stores workspace snapshots, logs, and turn sources in cleartext on disk | Enables zero-dependency local persistence, FTS5 search, and offline digests ({§db-durability}, {§content-store}). | Place `PLURNK_SERVICE_STATE_ROOT` on encrypted `0700` storage ({§host-path-layout}) and tune `PLURNK_SERVICE_RETAIN_*`. |
