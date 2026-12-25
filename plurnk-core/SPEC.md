# plurnk-service — Specification

Canonical contracts plurnk-service exposes, architecture it implements, promises it makes to the constellation (`plurnk-contracts`, `plurnk-providers`, `plurnk-schemes`, `plurnk-mimetypes`, `plurnk-execs`, the user-facing `plurnk` CLI). `AGENTS.md` covers process; this file covers contract.

## Contents

- [Glossary](#glossary)
- [Architecture](#architecture)
- [Sessions and workspace boundaries](#actor-boundary-sessions-and-workspace-boundaries)
- [File membership and project roots](#membership-file-membership-and-project-roots)
- [Loop scheduling and lifecycle](#session-loop-lifecycle-loop-scheduling-and-lifecycle)
- [Provider Contract](#provider-surface-provider-contract)
- [Scheme Contract](#scheme-scheme-contract)
- [Mimetype Contract](#mimetype-mimetype-contract)
- [Search indexing](#persistent-search-index-search-indexing)
- [Channel Topology](#channels-channel-topology)
- [Op Surface](#op-surface)
- [Text line anchors](#line-anchors-text-line-anchors)
- [EDIT](#edit-edit)
- [READ](#read-read)
- [The Log](#log-history-projection-the-log)
- [COPY](#copy-copy-engine-orchestrated)
- [MOVE](#move-move-engine-orchestrated)
- [FIND](#find-find)
- [Messaging and turn disposition](#send-messaging-and-turn-disposition)
- [Executions](#exec-executions)
- [Proposals and client interactions](#proposal-proposals-and-client-interactions)
- [Stream Model](#stream-stream-model)
- [Storage Model](#storage-model)
- [Extension composition](#core-extension-composition-extension-composition)
- [Bundled Set](#bundled-set-bundled-set)
- [Grammar Dependency](#grammar-dependency)
- [Operator Configuration](#operator-config-operator-configuration)
- [Module seam](#rpc-module-seam)
- [Workspace Functionality](#functionality-coordinator-workspace-functionality)
- [Application interface](#methods-application-interface)
- [Packet assembly](#packet-assembly-packet-assembly)
- [Packet shape](#packet-packet-shape)
- [Matcher selection and text regions](#matcher-dispatch-matcher-selection-and-text-regions)
- [Testing and evidence](#test-artifact-retention-testing-and-evidence)

---

## Glossary

### §lifecycle-terms Lifecycle, storage, execution, and packet vocabulary

```mermaid
flowchart LR
    W["Workspace<br/>shared resources and configuration"] --> K["Session<br/>actor and history"]
    K --> L["Loop<br/>queued-to-terminal work"]
    L --> T["Turn<br/>one admitted scheduling unit"]
    T --> O["Op<br/>one statement / action row"]
    H["ACP v2 sessionId<br/>&lt;workspaceId&gt;#&lt;sessionName&gt;"] -. binds to .-> K
    R["session/prompt &amp; session/update<br/>ACP v2 session stream"] -. drives &amp; observes .-> L
    A["_plurnk/action<br/>workspace &amp; VM bridge"] -. executes on .-> W
```

| Term | Layer | Meaning |
|---|---|---|
| **agent** | PLURNK | The plurnk runtime acting in-workspace as the `_plurnk` session ({§actor-boundary}), never a privileged singleton owning entries ({§execution-output-identity}, {§machine-processes}). |
| **workspace** | Core | Durable shared resources, configuration, and optional `project_root`. Identity: `workspaces.id`; mutable label: unique `workspaces.name`. |
| **session** | Core | Durable actor and history over one workspace (`parent_session_id` optional, one process-local cancellation scope while active). |
| **loop** | Core | Queued-to-terminal unit of work within a session (`100` pending · `102` running · `200` done · `202` waiting, {§send} · `413` input-capacity · `429` turn ceiling · `499` cancelled · `500` failed · `504` timeout, {§operator-config-workspace-settings} · `508` runaway). |
| **turn** | Core | One durable, producer-neutral batch of ordered operations (`(loop_id, sequence)`) authored by `model`, `client`, or `_plurnk`; only a model turn assembles a packet and owns an emission call. |
| **model call** | Core/provider | One logical `provider.generate` invocation (`(turn_id, sequence)`); emission attempts and BARE inferences share this owner while retries are physical requests beneath it. |
| **op / statement / action / dispatch** | Core | An op is one lowered `mcp` tool call or internal statement ({§turn-record}), represented as a `PlurnkStatement` AST, dispatched to its scheme handler, and recorded as a `log_entries` action row at `log:///<L>/<T>/<S>/<op>` (or `op='error'`, {§operation-results}). |
| **ACP v2 session (`sessionId`)** | ACP | Qualified `<workspaceId>#<sessionName>` session address bound via `session/new`, `session/resume`, or `session/fork`, driven by `session/prompt`, and observed on `session/update` ({§acp-daemon-client}). |
| **entry / channel** | Storage | Canonical state unit `(workspace_id, scheme, authority, pathname)` ({§db-migrations}) holding named `channels` (`body`, `stdout`, `stderr`, `headers`, `symbols` with `content`, `mimetype`, `weight`, and `state`: `static \| active \| closed \| errored`) plus scheme `attributes`. |
| **scheme / mimetype / provider** | Extensions | Addressable namespace handler ({§scheme-surface}), content-type structural projector ({§mimetype}), and LLM transport adapter ({§provider-surface}). |
| **status / proposal state / outcome** | Execution | Operation HTTP status on `log_entries.status_rx` ({§operation-results}); proposal lifecycle `proposed \| resolved \| failed \| cancelled` ({§proposal}); short terminal reason string (`outcome`). |
| **writer / origin / writable_by** | Authority | Identity authoring a write (`model \| client \| _plurnk`, logged as `log_entries.origin`); engine enforces scheme `manifest.writableBy` with `403` ({§subscriptions}). |
| **verdict / strike / emission attempt / cycle** | Engine | End-of-turn ruling ({§tokenomics}); turn matching a rail ({§engine-rails}); provider exchange under {§emission-admission}; repeated operational inputs/results ({§engine-rails}). |
| **BARE inference** | Engine | Isolated child-provider model call whose response becomes an ordinary BARE log result without session, packet, tools, or output grammar ({§op-methods-op-dispatch}). |
| **approval owner / proposal / resolution** | Governance | Workspace-scoped approval recipient ({§session-ownership}); deferred side-effecting action ({§proposal-disposition}); client decision settling a proposal or interaction ({§methods}, {§acp-proposal-resolve}). |
| **packet / log / render** | Packet | Turn's optional model-exchange record (`sections`, plus `assistant`/`assistantRaw` on admitted emission); chronological `log` section of in-scope `log_entries`; packet computation under {§packet-assembly} and {§packet}. |

---

## Architecture

### §observability-boundary Observability and package boundaries

OpenTelemetry may observe PLURNK; it never becomes product state, failure transport, scheduler input, model teaching, or client protocol. Domain and client activity remain on ACP. Reusable packages and the daemon depend on the OTel API only; `@plurnk/plurnk-otel` constructs configured trace and metric providers from standard `OTEL_*` variables ({§otel-module}), while unconfigured or disabled processes keep no-op behavior and OTel Logs have no provider path. Telemetry shutdown runs at module `stop` ({§module-shutdown-order}); exporter failure never alters product results.

| Surface | Contract |
|---|---|
| HTTP & general spans | HTTP spans carry only an ACP-owned bounded route class (never pathname/query); other spans carry high-cardinality IDs while metric labels stay low-cardinality; prompts, reasoning, file bodies, arbitrary URLs, secrets, and extension payloads are never recorded by default. |
| W3C Trace Context propagation | Inbound `/acp` and `/mcp` requests extract valid W3C Level 1 `traceparent`/`tracestate` (`params._meta` taking precedence over HTTP/WebSocket headers; malformed values ignored per W3C Trace Context §3.2) into `MessageEvidence.traceContext`, and internal `WORK`/`FORK`/`SEND` `injectSession` boundaries snapshot the parent's active span context onto the child loop. The first active slice of a loop parents `"loop.run"` under the opening message's `SpanContext`; post-`202` wake slices start a fresh root `"loop.run"` span with OTel `SpanLink`s to the opening and newly arrived message `SpanContext`s so parked waits never inflate active latency. Outbound `http(s)://` scheme reads never emit `traceparent`/`tracestate`; outbound MCP calls follow `PLURNK_MCP_TRACE_PROPAGATION` ({§mcp-configuration}). |
| GenAI convention projection | `"loop.run"` carries `gen_ai.operation.name="invoke_agent"`, `gen_ai.agent.id` (`session://<name>`), `gen_ai.agent.name` (`persona` or session `name`), and `gen_ai.conversation.id` (`<workspaceId>#<name>`). Provider request spans follow the GenAI registry (`c88d504` on core v1.44.0): a `CLIENT` `chat {model}` span with `gen_ai.operation.name="chat"`, `gen_ai.provider.name` (constructed route provider ID, or `other`), `gen_ai.request.model`, settled `gen_ai.usage.input_tokens`/`output_tokens` ({§tokenomics}), `gen_ai.response.finish_reasons`, and failure `error.type` alongside Plurnk attempt/kind/status/loop/turn attributes. `"op.dispatch"` carries `gen_ai.operation.name="execute_tool"`, `gen_ai.tool.name`, `gen_ai.tool.type` (`"function"` or `"extension"`), and settled `gen_ai.tool.call.id` (`<L>/<T>/<S>`). |
| Service session composition | Both the service launcher and live/demo workspace helper compose ACP, Auth, MCP, OTel, Personas, Schedule, Skills, and Web statically ({§module-lifecycle}); management families and reference docs exist even with no enabled definitions, governed by {§operator-config-precedence}. The launcher binds the one listener ({§http-host}); the helper binds none ({§module-contract}). |
| Package export surface | `@plurnk/plurnk-service` exports only `./launch` ({§startup-admission}), `./evidence` ({§digest-evidence-reader}), and `./package.json`. |

### §startup-admission Startup, listener admission, and service commands

```mermaid
flowchart LR
    LISTENER["Bind HTTP listener<br/>unadmitted: HTTP 503"] --> DB["Acquire lock and<br/>admit SQLite schema"]
    DB --> DAEMON["Compose and<br/>start modules"]
    DAEMON --> CLIENT["Admit listener<br/>print readiness line"]
    CLIENT --> SELECT["Session selects or<br/>first uses a model"]
    SELECT --> PROVIDER["Construct and verify<br/>selected provider"]
    LISTENER -. failure .-> FAIL["Fail startup<br/>durable state untouched"]
    DB -. failure .-> CLOSE_LISTENER["Close listener"] --> FAIL
    DAEMON -. failure .-> TEARDOWN["Close started owners<br/>in reverse order"] --> FAIL
    PROVIDER -. failure .-> REPAIR["Return selection failure<br/>client remains available"]
```

- **Runtime floor**: Before any other module of `plurnk-service` evaluates, it checks `process.versions.node` against `engines.node`; below the floor it writes one stderr line naming both versions and exits `1` before binding a listener or touching durable state.
- **Listener and admission order**: The production service binds its listener ({§http-host}, directly on `PLURNK_SOCKET` (`--socket`, reclaiming stale unlistening socket files while refusing active sockets or non-socket files with `EADDRINUSE`), on `PLURNK_HOST:PLURNK_PORT`, or by adopting systemd `sd_listen_fds(3)` file descriptor `3` — `AF_INET`, `AF_INET6`, or `AF_UNIX` — when `LISTEN_PID` matches `process.pid` and `LISTEN_FDS=1`, scrubbing `LISTEN_PID`, `LISTEN_FDS`, and `LISTEN_FDNAMES` from `process.env` before snapshotting the boot environment and failing fast on malformed or multi-socket `LISTEN_FDS`) before creating, opening, migrating, or mutating anything in the durable data directory; losing the bind race (`EADDRINUSE`) exits `75` (`EX_TEMPFAIL`) and leaves storage byte-identical. Core answers `503 service-starting` until database admission and all module starts complete ({§module-contract}). Startup validates model selectors without provider I/O; provider construction and endpoint verification happen on session selection or first use. Any startup failure closes started resources in reverse order (`daemon`, `observability`, `database`, `listener`).
- **Readiness line & startup posture**: Once admitted, the service writes operator posture diagnostics to `stderr` (authentication status, a warning when bound unauthenticated or without HTTPS `PLURNK_AUTH_ISSUER` on a non-loopback TCP host, and model-route guidance when modelless) and prints one stdout line `plurnk-service acp=<url> db=<json string> route=<json string>` (with IPv6 hosts bracketed, Unix sockets formatted as `http+unix://<percent-encoded-path>/acp` or `http+unix://fd%3A3/acp`, and `db`/`route` JSON-encoded). After readiness, `discover` distinguishes this daemon from any other listener.
- **Daemon launcher (`@plurnk/plurnk-service/launch`)**: Spawns a daemon argv with caller-supplied `readyTimeoutMs` and `stopGraceMs` ({§host-path-layout}), resolving on the readiness line with `{ acpUrl, dbPath, route, logFile, stop }`. Failed starts stop and await the child before throwing with both output streams. `"private"` lifetime pipes streams to the parent and terminates with it; `"shared"` runs in its own process group, appends streams to `logFile` (default `<state dir>/service.log`), reads readiness from that file, and unrefs the child.
- **`plurnk-service stop` and `plurnk-service reload`**: `stop` reads the owning PID from the database lock, sends `SIGTERM`, and returns `0` once the process exits ({§module-shutdown-order}); an unlocked database reports not running and exits `0`. `reload` validates configuration offline, sends `SIGHUP` to the owning PID, invokes `StartedModule.reload` across active daemon modules, broadcasts `config/changed` (`{ workspaceId: null, scope: "service", key: "*" }`) to Watch subscribers, synchronizes through its `/health` reload barrier, and exits nonzero when invalid or when no daemon owns the database ({§operator-config-precedence}).
- **Explicit update (`PLURNK_SERVICE_UPDATEABLE`)**: Nothing phones a third party or installs packages automatically. Startup loads `$XDG_CACHE_HOME/plurnk/models.db` if present ({§model-catalog-cache}). When `PLURNK_SERVICE_UPDATEABLE=1` (default), `plurnk-service update`, `updateService()`, `service.update`, or `/update` atomically refreshes `models.db`, hot-swaps the active catalog overlay, and reports the running service version and package upgrade instructions. When `0`, update requests fail with `403 update-disabled`.

### §http-host Shared HTTP host and request origin

Core binds one HTTP listener on `PLURNK_SOCKET`, `PLURNK_HOST:PLURNK_PORT`, or `LISTEN_FDS=1` (`fd 3`) and exposes `registerHttpRoute(prefix, handler)`, `registerHttpUpgrade(prefix, handler)`, and `httpAddress()` (`{ host, port, socketPath? }`, where `port === 0` on Unix domain sockets) on the application port ({§application-session-observation}, {§module-lifecycle}).

| Aspect | Rule |
|---|---|
| Readiness & disclosure probes | `/health` and `/.well-known/security.txt` are reserved by the listener (`registerHttpRoute` and `registerHttpUpgrade` reject them while permitting sibling mounts such as `/.well-known/oauth-protected-resource`). Before admission both answer `503 service-starting` (`application/problem+json`); once admitted, unauthenticated `GET` and `HEAD` on `/health` answer `200 OK` (`Content-Type: application/health+json; charset=utf-8`, `Cache-Control: no-store`, body `{"status":"pass"}`) and on `/.well-known/security.txt` answer `200 OK` (`Content-Type: text/plain; charset=utf-8`, `Cache-Control: public, max-age=86400`, RFC 9116 vulnerability disclosure body aligned with `SECURITY.md`) regardless of `PLURNK_AUTH_ISSUER`, while any other HTTP method answers `405 method-not-allowed` (`Allow: GET, HEAD`). |
| Quiescence, storage, & share exports | When the listener is bound, core mounts `GET /quiescence`, `GET /storage[?refresh=0\|1][&workspace=<name>\|workspaceId=<id>]`, and `GET /share[?format=sqlite\|digest-tar][&workspace=<name>\|workspaceId=<id>][&access_token=<token>][&assume_scope=<scopes>]` (`HEAD` returns headers without body; `OPTIONS` answers `204` preflight; subpaths answer `404`; other methods answer `405` with `Allow: GET, HEAD`). `/quiescence` and `/storage` enforce `admitBrowserOrigin` and `admitBearerRequest` (`allowQueryToken: false`) and return `200 OK` `ServiceQuiescence` or read-only `ServiceStorageStatus` JSON (`Cache-Control: no-store`, never mutating/reclaiming or resetting `idleSince`; {§service-quiescence}, {§storage-quota}). `/share` enforces `admitBrowserOrigin` and `admitBearerRequest` (`allowQueryToken: true` on `GET`/`HEAD`), defaults `format` to `sqlite` for whole-database exports and `digest-tar` when `workspace` or `workspaceId` is supplied (`400 query-invalid` if `format=sqlite` is combined with workspace scope), executes snapshot/digest generation in a worker thread under a single-flight export lease (`503 share-busy` with `Retry-After: 5` when concurrent; `"http:share"` quiescence blocker while active), streams `application/vnd.sqlite3` or `application/gzip` with `Content-Disposition: attachment` and `X-Plurnk-Share-Data: unredacted`, and deletes scratch artifacts on completion or client disconnect ({§share}). |
| Notifications stream | When the listener is bound, core mounts `GET /notifications[/<workspace>[/<session>]][?event=...][&since=now][&passive=0\|1]` (`HEAD` returns headers without body; `OPTIONS` answers `204` preflight; other methods answer `405 method-not-allowed` with `Allow: GET, HEAD`). Requests enforce `admitBrowserOrigin` and `admitBearerRequest` ({§credential-authority}, `Authorization: Bearer <token>` / `?access_token=<token>` and optional `Plurnk-Assume-Scope` / `?assume_scope=<scopes>`), path segments resolve `<workspace>` and `<session>` by positive integer ID or URL-decoded name without creating state (`404` when absent), query parameters accept only `event`, `since` (`now` only), `passive` (`0`, `1`, `true`, or `false`), `access_token`, and `assume_scope` (`400 invalid-filter` otherwise; `event` tokens validate against `DAEMON_NOTIFICATION_EVENTS`), and every SSE frame (`id: <epoch>:<seq>\nevent: <event>\ndata: <DaemonNotificationStreamEnvelope JSON>\n\n`, with `: heartbeat` on open and every `PLURNK_SERVICE_NOTIFICATIONS_HEARTBEAT_MS`, `0` = initial only) conforms to `DaemonNotificationEnvelope.json`. By default (`/notifications` Watch mode), connecting without an in-window `Last-Event-ID` immediately hydrates a tear-free `event: notifications/snapshot` (`reason: "initial" \| "restarted" \| "evicted" \| "malformed"`, bounded by `PLURNK_SERVICE_NOTIFICATIONS_SESSIONS` and `PLURNK_SERVICE_NOTIFICATIONS_EXCERPT_CHARS`) at `id: <epoch>:<watermarkId>` before streaming matching live transitions (`id > watermarkId`); in-window `Last-Event-ID: <epoch>:<seq>` replays missed matching transitions from the per-boot ring buffer (`PLURNK_SERVICE_NOTIFICATIONS_BUFFER`, default `512`; `0` disables replay) with zero snapshot overhead. Passing `?since=now` opts into tail-only streaming (skipping the initial snapshot and emitting `event: notifications/resync` on out-of-window `Last-Event-ID`); passing `?passive=1` (`1` or `true`) marks the stream as a passive supervisor observer that neither holds `"http:watch"` nor resets `idleSince` ({§service-quiescence}). Streams close immediately on module `close()`. |
| Prefix matching | Absolute pathnames claiming themselves and their subtree (`/` is root); longest mounted prefix with the matching handler kind (`route` vs `upgrade`) wins without falling through to a shorter prefix. |
| Admission & errors | Before activation every request gets `503 service-starting`; unparsable targets get `400 request-target-invalid`; unmatched paths get `404 route-not-found`; throwing handlers return `500 route-failed` (or abort in-flight streams) without crashing the listener ({§module-contract}). |
| Request origin & browser CSRF defense | `requestOrigin` resolves the request's `Host` over HTTP, else the listener's own address (`http://localhost` when `port === 0`; {§auth-oauth} resolves `https://` when fronted on loopback with `X-Forwarded-Proto: https`). `admitBrowserOrigin` rejects cross-origin browser requests (`Sec-Fetch-Site` / `Origin`) when `ALLOW_ORIGIN` is empty and rejects non-loopback `Host` headers on unproxied TCP loopback listeners (`port > 0`). |

### §service-quiescence Service quiescence and schedule-aware idle hibernation

`Daemon.quiescence()` (`ApplicationPort.quiescence()`, `_plurnk/action` `service.quiescence` under {§acp-action-binding}, and authenticated `GET /quiescence` under {§http-host}) evaluates `ServiceQuiescence` (`{ idle, idleSince, blockers, nextWakeAt }`, validated against `ServiceQuiescence.json`, {§application-session-observation}):

| Blocker / Field | Condition |
|---|---|
| `"loop:running"` | Active `ClientOperations`, active `DrainSupervisor` work or periodic `wait_poll_at` timers, or `loops.status IN (100, 102)` excluding loops paused solely on an indefinite human `review` proposal (`expiresAt === null`, {§proposal}). |
| `"exec:running"` | Active background `exec` spawns excluding durable `plurnk.question` interaction waiters ({§question-tool}). |
| `"workspace:deriving"` / `"workspace:preparing"` | Active search/membership derivations or in-flight workspace residency / Functionality transitions. |
| `"interaction:ephemeral"` | Non-durable in-memory client interactions (`toolName !== "question"`, such as MCP `mcp_input_required`). |
| `"http:watch"` | At least one open non-passive `GET /notifications` SSE stream (`?passive=1` / `?passive=true` streams do not hold `"http:watch"`). |
| Module blockers (`StartedModule.quiescence`) | Deduplicated sorted blockers contributed by started modules ({§module-contract}): `"acp:connected"` ({§acp-daemon-client}), `"mcp:connected"` ({§mcp-http-server}), `"mcp:active"`, `"mcp:resident"`, `"oauth:pending"` ({§mcp-module}), and `"schedule:delivering"` ({§schedule-delivery}). |
| `nextWakeAt` & schedule posture | Earliest armed RFC 3339 wake timestamp contributed by started modules (`null` when none). When `nextWakeAt !== null` and `Date.parse(nextWakeAt) - now <= PLURNK_SERVICE_IDLE_SCHEDULE_HORIZON_SEC * 1000` (default `60`s), adds `"schedule:imminent"` in all modes; beyond the horizon, `PLURNK_SERVICE_IDLE_SCHEDULE_MODE=hold` (default) adds `"schedule:armed"`, whereas `delegate` adds no blocker while retaining `nextWakeAt` for an external wake supervisor. |
| `idle` & `idleSince` | `idle` is `true` iff `blockers` is empty; `idleSince` tracks the monotonic RFC 3339 timestamp since `blockers` became empty and resets to `null` on any blocker, non-passive discrete/runtime notification, or non-probe HTTP/WebSocket request (`/health`, `/.well-known/security.txt`, `/quiescence`, `/storage`, `?passive=1` observer stream connects/handshakes, and passive stream writes via `appendPassiveStream` / `closePassiveStream` or `?passive=1` `stream.append` / `stream.close` never reset `idleSince`, {§stream}). |
| Automatic idle hibernation (`PLURNK_SERVICE_IDLE_EXIT_SEC`, `PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC`) | Host-only integer seconds (`PLURNK_SERVICE_IDLE_EXIT_SEC=0` default = stay resident; `PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC=10` default). When `PLURNK_SERVICE_IDLE_EXIT_SEC > 0` and `idle` holds continuously for at least the effective threshold — `min(PLURNK_SERVICE_IDLE_EXIT_SEC, PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC)` while the incarnation has observed only passive/probe traffic since admission (`PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC > 0`), upgrading permanently to `PLURNK_SERVICE_IDLE_EXIT_SEC` on the first active request or notification — `plurnk-service start` broadcasts `service/hibernating` (`{ idleSince, nextWakeAt }`, `workspaceId: null`, `sessionId: null`) to attached `/notifications` and passive ACP observers, initiates HTTP listener closure synchronously so incoming socket-activated SYNs queue in the kernel backlog rather than receiving `503` while teardown drains open passive observer streams, suspends durable `202` human `review` proposals and `plurnk.question` interactions (which `session/resume` replays on next wake, so passive `?passive=1` observers treat `service/hibernating` as intentional quiescence rather than reconnecting eagerly), runs `PRAGMA wal_checkpoint(TRUNCATE)`, closes the database lock, and exits `0`. |

### §credential-authority Credential authority

`daemon.credentials` (`CredentialAuthority`, {§application-session-observation}) mediates bearer credential verification across all mounted faces (`/acp`, `/mcp`, `/notifications`, `/quiescence`, `/storage`, `/share`, `/render/mermaid`). By default no `CredentialFace` is published (`face() === null`), zero credential files are written beside `plurnk.db`, and requests admit without bearer tokens (while still honoring optional monotonic request capability attenuation via `Plurnk-Assume-Scope` or `?assume_scope=`, {§http-admission}). When an authentication module such as `@plurnk/plurnk-auth` (`PLURNK_AUTH_ISSUER` or `PLURNK_AUTH_WAG_ISSUERS`, {§auth-oauth}) publishes `{ issuer, scopesSupported, verify }` at `setup()` ({§module-contract}), `admitBearerRequest` enforces `Authorization: Bearer <token>` (plus `Sec-WebSocket-Protocol: bearer.<token>` / `?access_token=<token>` on WebSocket upgrades, `/entry`, `/entries`, `/files`, `/share`, and `/notifications`), applies optional monotonic `Plurnk-Assume-Scope` / `?assume_scope=` attenuation (`Assumed ⊑ Verified`), forwards verified `scopes` and `expiresAt` (evaluating both numeric `<workspaceId>` and symbolic `<workspaceName>` qualifiers across `acp[:<ws>]`, `session[:<ws>]`, `actor[:<ws>]`, `files:<read|write>[:<ws>]`, and `schedule:<read|write>[:<ws>]`, and closing long-lived WebSocket and SSE streams on `/acp`, `/acp/<workspaceId>/files/live`, `/notifications`, and `/mcp` cleanly when `expiresAt` elapses without cancelling running loops, {§acp-session-owner}), challenges unauthenticated or invalid tokens with `401` and RFC 9728 `resource_metadata="<resource-origin>/.well-known/oauth-protected-resource"`, and refuses malformed capability scopes, attenuation escalations, or configured-scope omissions with `403` RFC 6750 `error="insufficient_scope"` ({§acp-http-authorization}, {§session-capability-scope}). When an authenticated exterior adapter admits a waking prompt via `runLoop({ ..., principal, actor })`, the daemon records the caller's verified `principal` (`{ subject, idToken?, expiresAt? }`, `readSessionPrincipal`) and active causal exterior actors (`ExteriorActorProfile[]`, deduplicated by `id` in arrival order excluding unnamed defaults, `readSessionCausalActors`) in process memory, inheriting across `work`/`fork`/`send` child sessions and clearing on unattended `_plurnk`/`schedule://` wakes, session/workspace deletion, or shutdown. A second `publish()` call throws a configuration error.

### §workload-identity Workload identity authority

`daemon.workloadIdentity` (`WorkloadIdentityAuthority`) mediates outbound cryptographic workload assertions (`typ: "oauth-wag+jwt"`, RFC 7523 `jwt-bearer`) and public JWKS discovery across daemon modules. `@plurnk/plurnk-auth` publishes `{ issuer, jwks, signGrant }` at `setup()` from a zero-mount setup module so headless/listener-less daemons can sign assertions using static JWKS registration; every session's immutable 128-bit `sessions.provider_identity` forms its never-reassigned workload subject `agent/<provider_identity>`. A second `publish()` call throws a configuration error.

---

## §actor-boundary Sessions and workspace boundaries

```mermaid
flowchart LR
    child["Child session"] -->|"durable activity<br/>environment door"| parent["Direct parent log"]
    actor["Any session"] -->|"mutate workspace:/// commons"| commons["Workspace commons"]
    commons -->|"one body-suppressed broadcast occurrence"| logs["Every existing session log"]
    actor -->|"SEND to named session<br/>voice door"| log["Addressed session log"]
    client["User / client"] -->|"runLoop (session/prompt)<br/>voice door"| log
```

- **Session isolation & attribution**: A packet renders only the assembling session's log alongside shared workspace state ({§packet}, {§membership}). `origin` (`model \| client \| _plurnk`, {§scheme-surface}) records provenance ({§env-delta}) and never filters rows. Client management commands mutate workspace Functionality ({§module-lifecycle}) while client ops journal in `_plurnk` ({§connection-lifecycle}).
- **Two cross-session doors**:
  1. *Environment door*: Direct child durable activity ({§env-delta}) enters only the direct parent's log (never republished to grandparents), and successful mutations of `workspace:///` emit one broadcast occurrence to every existing session (unioned with parent lineage so a parent never gets duplicate rows). Intermediate child activity and commons broadcasts never wake; only a child's terminal disposition wakes a parked parent ({§session-loop-lifecycle}).
  2. *Voice door*: Directed `runLoop` (`session/prompt`), `plurnk.send({ target: "session://name", text })`, or exact-message replies ({§message-arrival}) enter the addressed session's log and wake idle or waiting work.
- **No mutex & self-hosting**: Sessions share workspace state without session locks; stale writes reject at anchor or revision boundaries ({§line-anchors}, {§file-snapshot-revision}). Work with an operation runs as the unmintable `_plurnk` session (`DispatchAsPlurnk` for reference materialization), while git membership ingestion, disk-divergence `source=file` narration, search derivation, and packet/budget rails stay in the kernel.

### §session-ownership Session ownership and client interaction routing

Every session has one durable workspace-scoped approval owner (`session_owners`), enforced by database invariant. Root sessions take an explicit owner or default to `_plurnk`; `WORK`/`FORK` children inherit their parent's owner; `SEND` and scheduled messages preserve the recipient's owner; explicit client control attachment claims a model session and its model descendants (including pending interaction recipients) without ever claiming `_plurnk`.

- **Owner capabilities & proposals**: An owner declares its implemented client tools and whether it is `interactive` (attended by a person); `_plurnk` implements no tools and is non-interactive. Proposals record their session's owner and disposition (`review`, `accept`, or `reject`); `review` waits only for that owner.
- **Client interactions**: Clarifications and questions route to the session's owner only when it is `interactive` and declares the tool; otherwise the request fails immediately with `501` without parking. Only the recorded recipient may resolve the pending interaction.

### §session-initialization-entry Turn-0 orientation and reference materialization

Workspace reference documents and consolidated global instructions are reconciled directly into `plurnk:///` and `mcp:///` workspace entries (`Engine.reconcileReferenceEntries`, {§tools-resource-materialization}) without minting `_plurnk` administrative loops, turns, or log history, emitting no ambient broadcasts and pinning zero superseded catalog revisions.

- **Global, project, and session instructions**: LoopDocs materializes consolidated global XDG `AGENTS.md` and `AGENTS.local.md` ({§packet-inject}) at `plurnk:///AGENTS.md` and `plurnk:///AGENTS.local.md`. Root `<projectRoot>/AGENTS.md` and `<projectRoot>/AGENTS.local.md` (regardless of git ignore status, unless excluded) and nested `<projectRoot>/<subtree>/AGENTS.md` (unless ignored or excluded) and `<projectRoot>/<subtree>/AGENTS.local.md` (regardless of git ignore status, unless excluded) within the root repository (stopping at any nested `.git` repository or submodule boundary, #1400) are admitted at their real project paths (#1350, #1353). Global `plurnk:///AGENTS.md` and `plurnk:///AGENTS.local.md`, root `<projectRoot>/AGENTS.md` and `<projectRoot>/AGENTS.local.md`, and `session://<session>/AGENTS.md` ride the `system-policy` packet section on every turn ({§packet-assembly}) rather than turn-0 `READ`s (#1392). Absent files produce no entry and no `404`.
- **Catalog preview (`PLURNK_SERVICE_FILES_ITEMS`)**: When non-zero (`-1` for markerless page, positive `N` to cap `*`), turn 0 foists orienting `FIND` and `READ` operations in order with verb-led asides: `skill://*/SKILL.md` (`1,-1`, `find skills`, {§skills-sources}), `skill://plurnk/!(SKILL).md` (`find plurnk skill guides`, {§tools-resource-materialization}), `persona://*/PERSONA.md` (`1,-1`, `find personas`, {§persona-discovery}), `mcp:///*.md` (`1,-1`, `find mcp servers`, {§functionality-model-projection}), `READ` `mcp:///plurnk.md` (`1,-1`, `read plurnk mcp server`, when `read` auto-settles), `READ` `mcp:///plurnk/done.json` (`$.examples`, `read plurnk done tool schema`, when `read` auto-settles), `READ` `skill://plurnk/pattern.md` (`//table[1]`, `read pattern dialects`, when `read` auto-settles), `*` (`find project folder entries`), `workspace:///*` (`find workspace extended storage`), `session://<session>/*` (`find session extended storage`), and `<scheme>:///*` (`find <scheme> streams`) for each external passive-stream scheme present in the workspace ({§stream}). Turn 0 surveys run unconditionally when resources exist; unregistered schemes and operations selecting zero items are omitted before recording.
- **Turn-0 execution**: Before a model session has inference history or a `200` `initialization` turn, its opening loop starts with one packetless `{ producer="_plurnk", kind="initialization" }` turn (`init` rows) submitted through {§turn-record} and {§op-methods-op-dispatch}, closed by a single `NOTE` (`Surveyed workspace capabilities, reference docs, and root entries; next turn, inspect Open Work, distill findings and plans into notes alongside tool calls, and resolve every open obligation.`, `aside: "plan"`) when any survey runs, recording its born-folded `ops://<session>/<L>/1` emission row ({§turn-source-resources}) and replaying as the opening `assistant` turn in `emission-history` ({§emission-history}). If a loop cancels or fails before its `initialization` turn completes `200`, any partial `initialization` rows retire from `active_log_entries` (`active = 0`), are excluded from `emission-history`, and do not satisfy session initialization, so the next loop executes a complete Turn-0 baseline. Initial messages arrive in the first model turn (sequence `2`, {§message-arrival}).

### §machine-processes Session topology, fork, archiving, and deletion

```mermaid
flowchart TB
    workspace["Workspace"] --> files["Project files & membership overlay"]
    workspace --> commons["Shared entries (workspace:///...)"]
    workspace --> parent["Session A (log, loops, session://a/...)"]
    parent -->|FORK| child["Session B (copied terminal log & session://b/... snapshot)"]
    files -->|"shared live"| child
    commons -->|"shared live"| child
```

| State | Owner & Fork Behavior |
|---|---|
| Project filesystem, membership overlay, `workspace:///`, `exec:///`, `http://` | Workspace-owned and shared live; never copied on fork. Workspaces themselves cannot be forked. |
| Named scratch (`session://<name>/...`) | Workspace-owned under literal namespace `<name>`. When the `sessions` row with `fork_event_boundary` is inserted, `sessions_fork_copies_history` ({§db-migrations}) snapshots quiescent `session://<donor>/...` entries (`COALESCE(fork_source_session_id, parent_session_id)`) into `session://<child>/...` without rewriting body text. |
| Log, loops, turns, curation, and accounting | Session-owned. Fork copies the donor's (`COALESCE(fork_source_session_id, parent_session_id)`) loops, turns, and `log_entries` (bounded through `fork_through_log_entry_id` when cut at a point-in-time cursor, reconstructing exact historical active/folded curation at the cut from `log_curation_effects`) as settled terminal history (`100`/`102`/`202` and mid-cut loops clamped to `200`, in-flight turns closed without fabricating disposition, stream subscriptions omitted), preserving `prompt_source`, `weight`, and observation cursor while copying zero provider cost ({§tokenomics}) and keeping supervision lineage on `parent_session_id`. |
| Session identity & origin | Each session carries `origin` (`model` or `_plurnk`; `WORK`/`FORK` create `model` sessions regardless of operation producer, {§connection-lifecycle}) and an immutable unique 128-bit hex `provider_identity` (`sessions.provider_identity`, {§provider-interface}). |
| Place archiving (`archived_at`) | Archiving a workspace marks the workspace alone; archiving a session marks it and its subtree (`archived_by` naming the root of the archive group; `409 live-work` if any covered session holds a live loop, {§session-loop-lifecycle}, open stream, pending proposal, or pending question). Starting a live loop or selecting a workspace by its default folder name ({§execution-output-identity}) unarchives it; `listWorkspaces`, `listSessions`, and `overview` ({§methods-workspace-create}) filter by `archived_at` and emit `workspace/archived` / `session/archived` (`archivedAt`). `deleteSession` permanently removes a quiescent session and its subtree (`session/deleted`). `setSessionTitle` stores a normalized human-readable title (`session/titled`). |

### §session-scheme Session scheme addressing, delegation, and collection

- **Authority & scratch scope**: `session://<name>/<path>` keys workspace entries by literal `authority = <name>` (`workspace:///<path>` has `authority = ""`; `session:///<path>` is refused with `400 named-session-required` pointing to `workspace:///`). Any session in the workspace can `READ`, `FIND`, `EDIT`, `COPY`, `MOVE`, or `KILL` any `session://<name>/<path>` entry without ancestry checks ({§execution-output-identity}, {§scheme-address}), and entries outlive their namesake session. `plurnk:///` and `mcp:///` are read-only reference schemes reconciled by `_plurnk` ({§tools-resource-materialization}, {§skills-sources}).
- **Minting & control addressing**: Minted session names must match `SESSION_NAME` ({§path-syntax}, `^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$`, case-sensitive; `_plurnk` is unmintable, though readable by `readLog` / {§methods-workspace-create}). Session control addresses (`WORK`, `FORK`, `SEND`, `READ`, `KILL`) must be authority-only `session://<name>` with no userinfo, port, pathname, query, or fragment (`400 control-address-invalid`), `~` is never an alias, and `plurnk.edit` on `session://<name>` fails with `400 session-entity-not-editable`.
- **Delegation (`WORK`, `FORK`) and messaging (`SEND`, `KILL`)**:
  - `plurnk.work({ target: "session://<name>", text, persona?, model?, effort?, outputSchema? })` spawns a fresh child if `<name>` is unused ({§connection-lifecycle}), binding optional `persona` (`sessions.persona`, {§persona-discovery}) and resolving optional `model` / `effort` (`explicit > persona > parent spawnPolicy`, {§session-model-selection}), or delivers its non-empty prompt as a message to the existing session `<name>` (`attrs.delivered = "message"`; passing `persona`, `model`, or `effort` to an already-existing session fails `409 spawn-options-existing-session`). Omitting `target` auto-allocates an 8-hex-character name ({§execution-output-identity}).
  - `plurnk.fork({ target: "session://<name>", from?: "session://<donor>", text, persona?, model?, effort?, outputSchema? })` (or addressless `plurnk.fork`) branches the calling session — or, when `from` names a quiescent model session in the workspace (`404 fork-donor-not-found` when absent, `425 donor-busy` when holding live loops or open streams), branches `<donor>`'s settled log, scratch, session module state, `persona`, and generation policy while keeping supervision lineage (`parent_session_id`) under the caller — into a fresh name; if `<name>` already exists, `FORK` fails with `409 session-name-conflict` naming `plurnk.work` and `plurnk.send` on `session://<name>`. Inherited loops are terminal so {§loop-completion} sees only the branch's new loop. Both `WORK` and `FORK` enforce `PLURNK_SERVICE_WORKSPACE_SESSIONS_MAX_ACTIVE` (`508`) and require a non-empty prompt (`422 spawn-prompt-empty`).
  - `plurnk.send({ target: "session://<name>", text, outputSchema? })` delivers a non-empty message or attachment ({§op-methods-op-dispatch}; `422 message-empty` when blank, `404` when absent) to `<name>`, folded into a running loop or queued as a new loop (`202` parked loops re-queue to `100` without firing `loop/terminated`). Optional `outputSchema` on `WORK`, `FORK`, or obligating `SEND` validates against JSON Schema 2020-12 at admission (`400 output-schema-invalid-definition` when malformed, combined with `reply: false`, or targeting a non-session recipient). `plurnk.kill({ path: "session://<name>" })` cancels the session's active tree (`404` when absent).
- **Collection (`plurnk.read({ path: "session://<name>" })` and `ops://<name>/<L>`)**: Each concluded child loop reaches its direct parent as an `_plurnk` `READ` of `ops://<name>/<L>` ({§message-completion}, {§message-arrival}, {§env-delta}), and `plurnk.read({ path: "session://<name>" })` (or `ops://<name>/<L>`) collects that same terminal result on demand without `lineAnchors` ({§session-loop-lifecycle}): `404` if absent, `425 loop-running` (`resource: "ops://<name>/<L>"`) while unresolved, `200` with answer content on completion (plus sibling `#json` `application/json` on `session://<name>#json` and `ops://<name>/<L>#json` whenever the settled reply validated structured JSON; scratch writes to `session://<name>/<path>#json` refuse `400 channel-derived`), or the child's exact failure status and Problem on error.

### §child-orientation Open-work orientation and Session footer

Every model packet includes two orienting blocks in the status clump below `## Log` ({§packet-assembly}), carrying no date, time, or timezone anywhere:

- **`## Session`**: Renders `{"path": "session://<name>", "parent": <"session://..." | null>, "loop": L, "turn": T, "owner": {"address": "<owner>", "interactive": <boolean>}}`, naming the actor, its parent, the `(L, T)` coordinate this packet's response will occupy (`reasoning://<session>/L/T`, `ops://<session>/L/T`, `log:///L/T/*`), and its owner's attendance ({§session-ownership}), plus an optional factual `turns: { "used": U, "max": M, "remaining": R }` meter (`R = max(0, M - U)`, 1-based session-tree model-call count inclusive of this turn's call against effective `PLURNK_SERVICE_MAX_TURNS` / `maxTurns`, emitted only when `max > 0` and `used >= max * PLURNK_SERVICE_BUDGET_PRESSURE || max - used <= 1`, and omitted completely otherwise; when `M > 1`, `U >= M` (`remaining = 0`), and `openMessages` is non-empty on a model turn, the packet also emits a `final_turn` `warn` notice in `## Notices` and live `notice/event`, {§operation-results}).
- **`## Open Work`**: Always renders (even when all lists are `[]`, as the deliberate exception to empty-section omission) as `{"sessions": [...], "streams": [...], "messages": [...]}`, listing unconcluded child sessions unioned and deduplicated with live correspondent sessions holding an unanswered message sent by this session (`status: 100 | 102 | 202`, `path: "session://<name>"`), active stream subscriptions, and unclosed inbound Open Messages owed by this loop (`openMessages`, carrying `outputSchema: "message://<session>/<key>#schema"` only when an `outputSchema` contract is bound to that Open Message, and never foreign outbound message URIs; {§loop-completion}, {§schedule-delivery}). Each active stream pointer carries `detail: "elapsed <E>s; output unchanged <U>s; <channel> <lines> lines (+<growth> bytes)"` (or `output timing unknown` when `output_changed_at` is null); `opened_at` is fixed at subscription open, while `output_changed_at` resets atomically only when a published channel's content actually changes ({§exec-stream}).

## §membership File membership and project roots

File membership is the working-set enrollment boundary for Plurnk's file tooling (`READ` with `@hash` line anchors, diff-reviewed `EDIT` against materialized snapshots, EMI disk-divergence tracking, and `FIND` FTS5/symbol indexing) — seeded by `git ls-files` and filtered by `.gitignore` and `!exclude` so the catalog and index stay clean without bulk-materializing the disk (executors like `sh` operate outside file membership). A file is a member of a workspace when Git tracks it or a `members` definition includes it and none excludes it: `(tracked ∪ include ∪ created) − exclude`. Every member path resolves relative to `workspaces.project_root` (null is headless). Internal entries do not participate in the project-file disk loop.

```mermaid
flowchart LR
    git["Git tracked"] --> resolve["Resolve workspace membership"]
    include["include"] --> resolve
    exclude["exclude"] -->|subtract| resolve
    resolve --> materialize["Pre-turn materialize<br/>disk → file snapshot"]
    materialize --> read["READ snapshot"]
    materialize --> edit["EDIT against snapshot"]
    edit --> proposal["Proposal"]
    proposal -->|"client accepts or loop auto"| cas["Validate captured file revision"]
    cas -->|"file snapshot → disk"| project["Project file"]
    project --> materialize
```

| Concern | Rule |
| --- | --- |
| Baseline and exceptions | To a workspace a project file is **invisible** or **admitted by a `members` rule** ({§tools-resource-materialization}); ambient Turn-0 admission of arbitrary untracked files is prohibited ({§fs-write-surface}). Default host `members` definitions (`PLURNK_MEMBERS_git=git:**`, `PLURNK_MEMBERS_agents=**/AGENTS.md`, `PLURNK_MEMBERS_agents_local=**/AGENTS.local.md`) enroll the root repository's tracked `git ls-files` (sitting at `0` files without crawling disk on non-Git roots) and non-ignored / local instruction files (`AGENTS.md` / `AGENTS.local.md`, {§session-initialization-entry}); submodules (`160000` gitlinks) and nested `.git` repositories under `project_root` are repository boundaries excluded from `git:**` and `**/AGENTS(.local).md` scans, while path ignore checks resolve against the governing repository of the target path (#1400). Accepted file creations not already covered by an explicit `members` rule project as exact `origin: "workspace"` creation rules (`source: "create"`, origin `constraint`) in `workspace.members.list` so every member file maps to a visible governing rule; `PLURNK_MEMBERS_AUTO_ADD` governs read-time auto-enrollment ({§membership-auto-add}). |
| Native Git and hermetic execution | Core Git reads (`git ls-files`, `git status`, `git check-ignore -v`) execute the installed Git binary with ambient `GIT_*` and global/system config scrubbed, `core.fsmonitor=false`, `core.hooksPath=/dev/null`, and only the daemon user's `core.excludesFile` preserved. Repositories declaring `filter.<name>.clean` or `filter.<name>.process` are skipped with a `git_inspection_refused` notice. `PLURNK_SERVICE_GIT_ALLOWED` gates all Git subprocess inspection and `git:*` rules ({§operator-config-workspace-settings}). |
| Ignore attribution and edit gate | An ignore refusal or `discover` verdict names its rule (`<file>:<line>`) from `git check-ignore -v`; negated patterns re-include paths. EDIT is bounded by membership: existing non-members refuse 403 before reading or writing bytes; accepted creations recursively create missing parent directories. |
| Web discovery and retrieval | Web search is an ordinary MCP concern ({§mcp-model-projection}); executors prefetch discovered pages through the generic `content: null` `entry()` request ({§execution-output-identity}) into `WebFetcher`, which materializes sanitized readable projections under canonical HTTP URLs ({§scheme-address}) and omits failed candidates. |

### §membership-auto-add Overlay, auto-add, and SQL reconciliation

`workspace_constraints` holds projected `members` definitions (`source: "members"` for human definitions, `source: "model"` for model definitions, `source: "create"` for accepted creations) and `!glob` exclusions ({§tools-resource-materialization}); host- and client-authored `!glob` exclusions (`provenance.kind === "host-configuration" | "client-action"`) refuse model-originated (`caller === "operation"`) `disable` and `remove` with `403 members:functionality/exclusion-client-protected` regardless of `ProposalPolicy`. Exclusions follow specificity (`exact literal !path > exact literal path > wildcard !glob > ambient git / wildcard glob`): an exact literal `!path` bars that path everywhere, while exact literal inclusions (`!PathSyntax.hasGlob(glob)`) and patterns explicitly targeting an ignored directory bypass `.gitignore` and wildcard `!glob` curation; broad wildcard `source: "model"` globs respect `.gitignore`. Exclusions mask creation records without deleting their provenance ({§fs-write-surface}).

- **Auto-add (`PLURNK_MEMBERS_AUTO_ADD=1`)**: Model READ and FIND see untracked, non-ignored files on broad directory scans, plus regular files inside explicitly targeted gitignored or outside-root `../<dir>` directories and exact file paths on disk (within `PLURNK_SERVICE_PROJECT_ROOT_BASE` confinement, unless barred by an exact literal `!path` exclusion). Every scanned include pathname is canonicalized back to its `Namespace.canonicalize` workspace-relative key (including relative patterns whose traversal crosses filesystem root `/`) before registration so desired keys and entry reads always agree. Listing FIND rows mark candidates `untracked` without admitting them; content READ or text-matching FIND proposes a `202` `read`-effect admission (`{"files": [...]}`, settled under `PLURNK_SERVICE_EFFECT_READ`, {§exec-lifetime}, {§proposal}), emitting one `info` `member_added` notice per actually materialized path ({§diagnostic-observation}) and re-running the operation once with further admission proposals suppressed — so an unresolvable, confined, dangling, or raced-delete `read` settles as a deterministic RFC 9457 Problem rather than a bare `202` contradicting `wait`'s in-flight state (#1717). Client operations and `PLURNK_MEMBERS_AUTO_ADD=0` read members only.
- **Set reconciliation and SQL globs**: Membership reconciles in two SQL set statements (`INSERT … SELECT FROM json_each` and `DELETE … WHERE pathname NOT IN (json_each) RETURNING`), recording EMI divergence only when a removed path also left disk truth. `glob_match(pathname, glob)` (`src/sql/glob_match.ts`) evaluates {§find} directly in SQLite queries over `workspace_constraints`.

### §derivation-dedup-parallel Materialization, source projection, and search derivation

| Disk source | Durable body and materialization rule |
| --- | --- |
| Text within `PLURNK_SERVICE_FILE_MATERIALIZE_MAX_BYTES` (`-1` unlimited, or positive integer) | Verbatim Unicode under the detected textual mimetype; READ and EDIT use the snapshot. |
| Binary with or without readable projection | Bounded by {§mimetype-binary-input}: readable projections store derived `text/markdown` (EDIT returns 415); unprojectable binaries store an empty marker under the binary mimetype (READ uses {§binary-parity}, EDIT returns 415). |
| Oversized or failed acquisition | Remains a member with an empty body channel carrying a durable 413/failure producer result; stat-gated until policy or file metadata changes, while whole-file KILL streams a digest without materializing the body. |

Search maintenance deduplicates by hashing the representation's `content_hash` ({§tokenomics}), mimetype, reader identity, and `PLURNK_SERVICE_SEARCH_EXCLUDE` pattern without loading unchanged channel bodies into the process:

- **Bounded parallel derivation**: Distinct pending artifacts sort smallest-first and run under `PLURNK_SERVICE_DERIVE_CONCURRENCY`, writing symbol graphs in `PLURNK_SERVICE_DERIVE_STORE_BATCH` batches and joining all launched siblings before settling. Changed passes emit `preparing`, `indexing` heartbeats (`PLURNK_SERVICE_DERIVE_PROGRESS_HEARTBEAT_MS`), and `complete`/`failed` notices; FTS reads text from `derivation_texts` ({§content-store}) and retains `parseIssues` and `summary` metadata ({§mimetype-channel-selection}).
- **Member-local derivation failures**: Each completed artifact records `indexed`, `excluded`, `unsearchable`, or `failed`. A handler defect on one member (`MimetypeDerivationError` or `MimetypeInputError` under {§mimetype-error-policy}) attaches a terminal `failed` disposition for that representation and completes the pass with a `level: warn` `search_progress` notice naming the failed member; contract, persistence, missing-grammar, or abort failures remain fatal to the pass and leave the artifact `building` for retry.

### §file-snapshot-revision Snapshot revisions and serialized file commits

Materialization checks physical identity (`realpath` and full `stat` fingerprint including `dev`, `ino`, `size`, `mtimeNs`, and `ctimeNs`) and raw-byte SHA-256 digest: once a verified revision's timestamps have aged past the kernel clock's racy window, unchanged physical identity and `synced_sig` short-circuit re-reading and re-hashing the file, while any fresh/racy timestamp or stat drift re-acquires and hashes raw bytes before publishing the revision and channels in one database statement and recording observed external changes as `source="file"` `EDIT` rows ({§env-delta}, #1443). Final validation, atomic temp-file-and-rename publication or deletion, and projection settlement serialize per physical path within the daemon:

| Commit boundary | Filesystem and settlement outcome |
| --- | --- |
| Captured revision matches disk | Publish staged bytes atomically (preserving mode/ownership on replacement, and inheriting non-root ancestor ownership on creation when running as root) or unlink source (`KILL`/`MOVE`), stamping the new revision from written bytes so native writes are not narrated as external divergence. |
| Unknown baseline or observed drift | Return `409 edit-collision` without mutating disk ({§line-anchors} separately guards anchored neighborhoods before proposal). |
| Partial publication or rollback | If incorporation fails after existing-file replacement, report the partial update; if incorporation fails after new-file creation, unlink only the unchanged creation; if `MOVE` source drifts after destination publication, keep both and report conflict ({§move}). |

## §session-loop-lifecycle Loop scheduling and lifecycle

A session is a durable log advanced at runtime by an on-demand `SessionProcess` actor supervised by `DrainSupervisor`. A Session is durably live while any of its loops is unresolved (`100`, `102`, or `202`), and its runtime `SessionProcess` exists in the supervisor registry if and only if the session holds in-flight process-local obligations (an active loop incarnation, armed `202` poll timers, an optimistic wake coalescing window, pending stream or termination announcements, open streams, or explicit suspension), self-reaping synchronously on quiescence so idle sessions retain zero actors, timers, or cancellation controllers.

```mermaid
stateDiagram-v2
    [*] --> Idle: spawn on demand
    Idle --> Running: claim queued loop (100 -> 102)
    Idle --> Parked: arm 202 poll deadlines
    Idle --> [*]: quiescent (zero obligations)

    Running --> Parked: 202 park with no racing arrival or event
    Running --> Running: 202 park woken at atomic park boundary
    Running --> SettlingExit: conclude, throw, or epoch abort (499)
    SettlingExit --> Idle: reap streams, await local stream barrier, publish loop/terminated

    Parked --> Running: prompt injection or poll timer wakes 202 -> 100
    Parked --> Coalescing: stream or child completion while live obligations remain
    Parked --> Running: completion wake with zero remaining obligations or 0ms window
    Parked --> Idle: subtree cancel retires 202 loops (499)

    Coalescing --> Coalescing: sibling arrival rechecks obligations under initial deadline
    Coalescing --> Running: obligations quiescent or window deadline wakes 202 -> 100
    Coalescing --> Parked: wait condition remains unmet
    Coalescing --> Idle: subtree cancel or shutdown aborts epoch
```

| Invariant | Contract |
| --- | --- |
| Durable loop state machine and terminal result | Only `100 → 102`, `102 → 202`, `202 → 100`, and unresolved-to-terminal transitions are admitted; terminal rows are immutable and must carry `loops.terminal_result` (exact status and RFC 9457 Problem Details), while active rows have `terminal_result = NULL`. Completion and cancellation never borrow the last reply's body. |
| Serialized per-session control mailbox | Each `SessionProcess` serializes queue claims, prompt admission into open loops, atomic `202` park completion (status notice, timer reconciliation, unpublished-message check, and `eventOnly` wake check in one turn), timer reconciliation, and wake transitions through a FIFO control mailbox that never encloses inference, tool execution, or cross-session awaits. |
| Independent collection (`425`) | Reading an unfinished child (`plurnk.read({ path: "session://<running-child>" })`) returns `425 Too Early` without a strike or scheduler side effect; `WAIT` joins live obligations ({§loop-completion}). |
| Stream and child wake matrices | Streams are durable session subscriptions (`[0].stream: { state, ... }`, {§subscriptions}). At `WAIT`, open streams or live children park the loop (`202`); closed streams or terminated children with undelivered results continue immediately (`102`) to observe the terminal delta. |

### §session-wait-timing Durable waits, wake identity, and execution allowance

When a loop parks on live work or on an explicit positive timer (`wait({ seconds })` with `seconds > 0` while Open Messages remain unresolved, prior results are observed, and no same-turn reply `send`, turn failure, or pending completion is owed), `PLURNK_SERVICE_WAIT_SEC` (or explicit `seconds`, {§op-shapes}) commits `wait_poll_at` atomically with the wait revision; `wait({ seconds: 0 })` or an untimed idle `wait({})` continues at `102` without parking.

- **Wake identity and session-local timers**: `SessionProcess` owns its session's `(loopId, revision, dueAt)` poll timers (`O(1)` per-session teardown, never scanning other sessions) and wakes bind to the exact loop and wait generation. Each loop captures the session's completion revision and acknowledges it before inference only after every addressed reply/child terminal has crossed the observation cursor and every closed stream has published its terminal channels.
- **First-claim latency, pre-packet lane admission, and execution allowance**: `loops.claimed_at` is stamped once by trigger on first entry to `102`. At each turn boundary, `LoopDriver` resolves the loop's model policy and acquires its endpoint inference lane (`Provider.acquireLane`, {§provider-inference-admission}) before starting/resuming active execution timing, acquiring `WorkspaceGate`, materializing workspace state, or assembling the request packet—so queued sessions never block workspace mutations, emit `engine:turn` `turn_queued` telemetry on `runtime/telemetry` while waiting, cancel in $O(1)$ while queued, and snapshot fresh workspace/inbox state once admitted. The first admitted turn snapshots `PLURNK_SERVICE_LOOP_TIMEOUT_MS` ({§operator-config-workspace-settings}) on the loop; active execution segments (admitted turns, workspace turns, proposal waits, optimistic holds) consume that allowance via a monotonic clock, while parked, lane-queued, and offline intervals do not. Exhaustion aborts execution with `504`. After model emission settles, the active physical lane releases into bounded inter-turn session handoff (`PLURNK_PROVIDERS_LANE_BURST_MS` / `PLURNK_PROVIDERS_LANE_HANDOFF_MS`) before statement dispatch and explicitly yields in `0ms` on terminal outcomes, `202` parks, HITL proposal/interaction gates, `BARE` calls, exec holds, or recovery backoff.
- **Recipient selection and loop-addressed admission**: Unaddressed session arrivals select the running loop, else the oldest parked loop, else a new queued loop under `WorkspaceAdmission` followed by `SessionProcess` control serialization. When `runLoop` specifies an explicit `loopId`, admission requires that exact loop to belong to the session and remain unresolved, failing `409 daemon/admission/loop-not-open` rather than falling back to a new loop.

### §session-causal-admission Drains, cancellation, settlement, and restart recovery

`DrainSupervisor` supervises dynamic `SessionProcess` actors alongside per-workspace `WorkspaceAdmission` serializers. Cross-component acquisition obeys the strict partial order `WorkspaceAdmission(workspaceId)` $\prec$ `SessionProcess(sessionId)`: workspace admission may enter a target `SessionProcess` control mailbox, whereas a `SessionProcess` never acquires `WorkspaceAdmission` or awaits another `SessionProcess` control mailbox, routing causal completion wakes asynchronously through the supervisor (`loop_termination_wake_recipients` and direct parent sessions) while SQLite (`loops_settle_mailbox_on_terminate`, {§loop-completion}) owns atomic mailbox settlement and unreceived follow-up re-queuing.

```mermaid
flowchart LR
    DS["DrainSupervisor"] --> WA["WorkspaceAdmission (per workspaceId)"]
    DS --> SP["SessionProcess (per non-quiescent sessionId)"]
    WA -->|"strictly WA < SP"| SP
    SP -.->|"async completion wake"| DS
```

| Mechanism | Rule |
| --- | --- |
| Recursive cancellation and rotated epochs | `lifecycle_cancel_sessions` and `sessions_cancel_live_loops` atomically record `cancelled_through_sequence` and terminalize unresolved loops (`499`, `terminated_by = 'cancel'`) across the session subtree under `WorkspaceAdmission`. Each affected `SessionProcess` immediately rotates its cancellation `AbortController` epoch, marks open subtree subscriptions as scope-cancelled, and aborts the retired epoch so slow-dying cancelled streams settle as `skipped-aborted` / `skipped-cancelled` without contaminating subsequent loops or single-command `KILL` wakes. |
| Single terminal exit and local stream barrier | Exactly one owner (the winning `cancelTree` pass or `SessionProcess` exit settlement) reaps loop streams, awaits only that session's in-flight `stream/concluded` announcements (`O(1)` session-scoped barrier, {§notifications}), discards transient loop notices, publishes `loop/terminated` once, and dispatches causal wakes. |
| Child wake and non-sliding optimistic settlement | Every child task completion notifies its direct parent without injecting a prompt. `PLURNK_SERVICE_OPTIMISTIC_WAIT_MS` (default 5s; `0` disables) bounds both per-statement initiating stream settlement ({§op-methods-op-dispatch}) and, before model dispatch, a non-sliding `Coalescing` state in `SessionProcess` (`session.wake.settlement` span) that coalesces sibling stream/child arrivals (including completions recorded before the park boundary) while another obligation remains live. |
| Durable disposition and idle rule | A loop concludes only under {§loop-completion}; a concluded session retains history, reaps its `SessionProcess`, and spawns a fresh actor on a later addressed arrival. At turn boundaries, a committed `202` park survives a racing daemon-shutdown abort. |
| Daemon lock and restart recovery | Before opening transports, the daemon acquires an exclusive database-adjacent lock (`DaemonLock`), replacing dead-PID, stale same-PID (e.g., PID 1 in a restarted PID namespace/container), cross-boot, and same-namespace PID-reuse claims atomically while rejecting concurrent acquisition by another live process or the same process holding an active lock token. Graceful shutdown (`stopDaemon`) checkpoints and truncates the SQLite WAL (`PRAGMA wal_checkpoint(TRUNCATE)`) and suspends undecided human `review` proposals and `plurnk.question` interactions in place on parked (`202`) loops (`GracefulGateSuspendError`, {§proposal}, {§question-tool}). Boot recovery commits atomically: `100` loops restore drains; unparked `102` crash loops (triggering `loops_settle_mailbox_on_terminate`, {§loop-completion}), pending provider calls, crash-interrupted or post-decision proposed operations (`owner_vanished`, {§methods}), and non-question open subscriptions settle `500`; orphaned `message_completions.response_id` pointers clear to `NULL` while preserving `status`; ephemeral or orphaned client interactions are removed ({§proposal-projection}) while surviving `202` human `review` proposals and `question` interactions rebind their in-memory waiters before exterior transports open; and `202` loops not held on an undecided proposal requeue if obligations settled or restore guarded wait timers. |

### §turn-record Producer-neutral turn record

Every turn (`producer`: `model | client | _plurnk`; `kind`: `inference | initialization | operation | maintenance`) opens at status `102` (`completed_at = NULL`), orders operations by `(turn_id, sequence)`, preserves source-backed programs in `turn_sources` ({§log-history-projection}), and records `packet`/provider evidence only on `model`/`inference` turns.

- **Shared admission and selection snapshot**: Every admitted program parses once and dispatches through the same executor, which captures the session's log high-water mark before statement dispatch so log-targeted `KILL` operations cannot select rows emitted by their own turn (including {§turn-source-resources}).
- **Exceptional inference exits**: An exceptional exit completes any still-open turn it acquired without overwriting completed turns or fabricating provider evidence—settling `499` when caused by the owning abort signal, `504` on `LOOP_TIMEOUT_REASON`, and `500` on unrelated or `AggregateError` failures—and rethrows the original cause.

### Engine notifications: one bundle of daemon callbacks

The daemon's observation callbacks (stream, reasoning, and packet events, session wake, inject and cancel, operation settlement, and notices) are passed to `Engine` as one flat `EngineNotifications` bundle consumed directly by internal collaborators.

### §engine-rails Engine rails, cycle evidence, and provider recovery

After each admitted turn, the engine evaluates one inline rail verdict. Rail state (strike streak and cycle window) belongs to the durable loop across wakes and restarts, closing the cycle window on an actual `202` park or an output-allowance-cut turn ({§operation-results}).

| Mechanism | Rule |
| --- | --- |
| Strike sources and progress immunity | A turn earns at most one strike from: (1) a hard non-execution operation, parse, or provider response-contract/generation failure (`status >= 400`, excluding soft `404`, `409`, `413`, `416`, `425`, `501` and {§matcher-prefix-claims}), (2) an exact operation+result cycle across `MIN_CYCLES × MAX_CYCLE_PERIOD`, or (3) an empty turn ({§outside-text}). Settled contract-strike provider rows (`invalid_response`, `generation_failed`) and `max-commands-exceeded` rail rows notify live `log/entry` observers on settlement. A turn where any task-acting operation succeeded (`status < 400`, excluding `NOTE`, `WAIT`, and targetless `SEND`) is immune to hard-result strikes and resets the streak. Crossing `PLURNK_SERVICE_MAX_STRIKES` terminates at `508` (cycle) or `500` (`output_allowance`, `repetition`, `no_operation`, or `operation`, carrying `providerFailure.problem.detail` when a provider contract failure crossed the rail). |
| Cycle identity | Hashes ordered executed operations and results (operands, scopes, bodies, options, and `NOTE`/response bodies; or raw text for empty turns), ignoring source positions, asides, Problem `instance` URIs, and `NOTE` storage coordinates. |
| Provider recovery & heterogeneous route failover | Retryable availability failures ({§provider-failure-normalization}: `rate_limit`, `server_error`, `network_failure`, `deadline_exceeded`, `resource_interrupted`; never deterministic `request_rejected`, `unauthorized`, `quota_exceeded`, `capacity_exceeded`, or `model_refused` rejections) record a `_plurnk` Problem row (`attrs.retry = true`) and emit `provider_unavailable` without consuming emission attempts or scoring strikes. When the session's route resolves to an ordered multi-candidate chain ({§alias-parse}, {§session-model-selection}), turn admission first checks whether the active unfolded log carries native attachment kinds (`image`, `audio`, `pdf`, `video`) missing from the primary candidate's `inputModalities` and, when so, advances directly without error or `provider_unavailable`/`provider_recovered` notices to the first candidate whose `inputModalities` and context window admit the rebuilt multimodal packet (falling back to the primary's metadata-only projection when no candidate in the chain admits them). On retryable availability failures during capacity probing or generation, `ProviderAttemptRunner` advances immediately without backoff sleep to the next candidate whose `inputModalities` cover all packet attachments and whose `assessRequestCapacity` admits the curated packet (resolving the session's `effort` when supported by `candidate.supportedEfforts`, else the candidate's own configured effort, and recording each attempt's actual `(provider, model, responseModel, costUsd)` in `model_calls` and `provider_requests`). Once all compatible candidates in a pass fail availability, core backs off (`PLURNK_SERVICE_PROVIDER_RECOVERY_BACKOFF_MS` up to `PLURNK_SERVICE_PROVIDER_RECOVERY_BACKOFF_MAX_MS`) and reissues up to `PLURNK_SERVICE_PROVIDER_RECOVERY_MS`; when recovery is exhausted, core records `attrs.parked = true`, interactive sessions park at `202` ({§session-ownership}), and non-interactive sessions terminate with the provider's exact failure. |

## §provider-surface Provider Contract

Core consumes [`@plurnk/plurnk-providers`](../plurnk-providers/SPEC.md) through three entry points and one normalized inference ledger:

| Surface / Guarantee | Contract |
| --- | --- |
| `provider.generate(args)` | Invoked once per logical model call. Emission calls pass packet messages, session/turn coordinates, generation envelope, attribution tags, structured call attribution (`workspaceId`, `workspaceName`, `sessionId`, `sessionName`, `actor` from `loops.prompt_source`, `loopId`, `turnId`, and optional `DaemonModule`-contributed `moduleMetadata` when the route opts into `module`), and `callKind: "emission"`; `BARE` calls pass one user message plus call identity, structured call attribution, and `callKind: "bare"` ({§provider-interface}, {§provider-request-authority}). Outbound `X-Plurnk-*` HTTP headers are emitted only when explicitly opted in per provider or alias. Both wire `signal` to the session `AbortController` and supply `observeRequest({ provider, model })` to record each physical provider I/O before wire dispatch. |
| `provider.assessRequestCapacity` & `countPromptTokens` | Capacity verdicts ({§provider-capacity-admission}) govern context-envelope admission ({§tokenomics}); `countPromptTokens` measures complete requests without replacing the curation ruler. Provider capacity and identity are immutable per instance ({§provider-interface}). |
| Logical inference ledger | Every model call opens a `model_calls` row (`state = "pending"`), specialized by `turn_attempts` (turn-packet emissions) or `bare_inferences` (stateless `BARE` calls). Physical requests settle in `provider_requests`, and core verifies that returned `ProviderRequestAccounting` matches observed requests before accepting a response or classifying a `ProviderError`. |
| Metadata & `assistantRaw` | `generate` may return `meta: Record<string, unknown>` (defaulting to `{}`), persisted on `turns.meta` and forwarded opaque in `loopUsage(loopId).meta`. `assistantRaw` is opaque forensic evidence persisted on the attempt row. |

### §emission-admission Emission Admission, Retry, and Attribution

An emission attempt lowers any non-empty `assistant.content` to a leading `plurnk.note` and lowers each structured `mcp` wire tool call (`assistant.toolCalls`) into `PlurnkStatement` AST nodes ({§op-shapes}):

| Outcome | Rule |
| --- | --- |
| Admitted response | Admitted when (a) `assistant.content` contains no fabricated log heading or tool-result transcript (`### log:///`, `**<service>: <tool>**` followed by `- Result:` / `- Stream:`, or ``- Stream: `exec:///<runtime>/<hex8>` `` outside a string or code block), and (b) either the emission is genuinely empty (`emptyTurn`) or at least one `PlurnkStatement` is admitted from `assistant.content` / `assistant.toolCalls` ({§parse-recovery}, {§outside-text}). Admitted statements execute in program order; bounded tool-call lowering errors alongside admitted siblings record `400` log rows without resampling. |
| Private retry (`PLURNK_SERVICE_EMISSION_ATTEMPTS`) | When the entire emission is rejected before any statement closes (or fabricates a log heading or tool-result transcript), core records `accepted = 0` on `turn_attempts`. Unless `finishReason === "length"`, the provider uses deterministic sampling (`temperature === 0` or fixed `seed`), or every lowering error is a semantic `source === "visitor"` argument refusal on a valid `mcp` frame—all of which short-circuit immediately to exhaustion—core re-invokes `generate` with the exact same `messages` up to `PLURNK_SERVICE_EMISSION_ATTEMPTS` (default `2`), keeping prompt caches warm. |
| Exhaustion & recovery turn | Exhausting private attempts completes the turn at `102` without fabricating an `error` log row, records a durable body-suppressed `_plurnk` `emissionAttempt` row, and scores one contract strike ({§session-loop-lifecycle}). If the strike rail does not terminate the loop, the next turn projects the latest rejected text and parser diagnostic (preserving `diagnostic.recovery` as `directive` when present, {§diagnostic-observation}) once in `notices`. |
| Attribution & client metadata | Each attempt queries `attributions(context)` across schemes, executors, mimetypes, and the provider ({§extension-discovery}), passing the deduplicated sorted tags on `generate` and persisting them on `turn_attempts`. Workspace `client` (`1..128` printable ASCII chars, supplied on `workspace.create({ client })`) is stored on `workspaces.settings` and never sent to providers. |

### §provider-instantiation Provider Instantiation

`ProviderInstantiate` resolves model selectors through `@plurnk/plurnk-aliases` ({§alias-parse}) and constructs providers via `ProviderRegistry` (`discoverExternal`, `register`, `has`, `list`), caching instances by canonical `(provider, model, baseUrl, alias)` spec. `Mock` from `@plurnk/plurnk-providers` serves deterministic integration suites.

---

## §scheme Scheme Contract

Core mediates between the model and scheme handlers ([`@plurnk/plurnk-schemes`](../plurnk-schemes/SPEC.md)). Data and streaming schemes store resources in `entries` and `entry_channels`; control schemes (`session`, `plurnk`) act on runtime state without entry rows.

### §scheme-address Scheme Addressing and Entry Matrix

Core decomposes targets via RFC 3986 / WHATWG URL parsing ({§path-syntax}): namespace schemes fold authority into `pathname` (`authority = ""`), network schemes preserve `hostname[:port]` in `authority` and serialize `?query` into `pathname` ({§network-address}), and `#fragment` selects the channel ({§channel-selection}). Client `entry.read` acquires addresses through the same exact-READ pipeline.

| Scheme | Category | Address & Ownership | Mutability & Scope |
| --- | --- | --- | --- |
| `file` | `data` | Project-relative or `../` canonical key (`authority = ""`); workspace-owned | Model/client `EDIT` (with `textEditScopes` & `lineAnchors`), `COPY`, `MOVE`, `KILL` (reviewed via `202` proposals) |
| `workspace` | `data` | `workspace:///<path>`; workspace-owned scratchpad | Model/client `EDIT` (`textEditScopes` & `lineAnchors`), `COPY`, `MOVE`, `KILL` |
| `session` | `data` / `control` | `session://[<handle>]/<path>` (entry) or `session://<handle>` (actor); session-owned | Entry: model/client `EDIT`, `COPY`, `MOVE`, `KILL`; Actor: `SEND`, `WORK`, `FORK`, `KILL` |
| `http`, `https` | `data` | `http(s)://<host>[:<port>]/<path>[?<query>]`; workspace-owned | Acquired on `READ`/exact `FIND`; outbound `SEND` proposes (`202`); `lineAnchors: true` |
| `exec` | `streaming` | `exec:///<runtime>/<id>`; workspace-owned execution output | Created by runtime invocation; `READ`/`FIND` streams (`lineAnchors: true`), `SEND` stdin, `KILL` process |
| `log` | `data` | `log:///<loop>/<turn>/<seq>/<op>`; session-owned log receipts | `READ`, `FIND`, and context-curation `KILL` |
| `message`, `ops`, `reasoning`, `note` | `data` | `<scheme>://[<session>]/<coordinate>`; session-owned turn sources | Immutable turn-source evidence; `READ` and `FIND` (`lineAnchors: true`) |
| `plurnk` | `control` | `plurnk.<family\|question>`; control target | Administers `env`, `members`, `mcp`, `personas`, `skills`, `schedule`, or owner questions |

### §fs-namespace Filesystem Namespace, Canonical Naming, and Refusals

All `file` operations resolve targets through `Namespace` and `plurnk-uri` before touching SQLite or disk:

| Rule | Contract |
| --- | --- |
| Name resolution & home expansion | Local paths and `file://` URLs (decoded once from percent-encoding; rejecting `%00`, `%2F`, invalid UTF-8, or non-empty hostnames with `400 invalid-file-url`) resolve against `project_root` (or `os.homedir()` for `~` / `~/...`). A literal in-root `~` segment is written `./~`. |
| Canonical key & wire canon | Inside `project_root`, the stored `entries.pathname` and wire address are the normalized relative path (`src/a.ts`); outside `project_root`, the stored key is the relative climb (`../sibling/a.ts`) while model-facing wire/problem rendering spells the absolute path. Model-authored non-canonical spellings (`/abs/in/root` or `~/...`) resolve to the canonical key and emit a `path_normalized` notice. |
| Visibility & directory targets | Only paths granted by `git` or `constraint` (`members` / `create`) exist in `file`. Addressing a directory (inside `project_root`, or outside `project_root` when unconfined) on `READ` returns `404 path-is-directory` (`'*path*' is a directory.`) with recovery `mcp({ server: "plurnk", tool: "find", aside: "...", arguments: { path: "<dir>/" } })`; on `KILL` it returns `404 path-is-directory` and on `EDIT` it returns `403 path-is-directory`; on `find` (`{ path: "<dir>" }`, with or without trailing `/`) it surveys member and ambient candidate descendants. |
| Read/miss refusals | Where disk occupancy is probed (in-root `READ` and `readEntry`, or outside `project_root` when unconfined), an absent path returns `404 entry-not-found` (`No file exists at '*path*'.`, naming the key inside `project_root` and the absolute address outside it); where disk occupancy is not probed (`FIND`, `KILL`, confined outside-root paths, and headless workspaces), a miss returns `404 entry-not-found` (`No member of this workspace is at '*path*'.`). When `PLURNK_MEMBERS_AUTO_ADD=0` or an exclusion bars admission, an on-disk non-member file returns `404 entry-not-member` naming the active exclusion rule (`'*path*' is excluded from this workspace by '!*glob*'.`), the ignoring Git file and line (`'*path*' is not a member of this workspace (ignored at *file*:*line*).`) with `mcp({ server: "plurnk", tool: "members", aside: "...", arguments: { path: "<path>" } })`, or `'*path*' is not a member of this workspace.` with `mcp({ server: "plurnk", tool: "members", aside: "...", arguments: { path: "<path>" } })`. |

### §fs-write-surface Filesystem Write Surface and Creation Incorporation

Existing member writes follow their grantor (in-root members and constraint-granted outside members are read-write; Git-only outside members are read-only). Creating a new file is one producer-neutral transaction across `model`, `client`, and `_plurnk`:

| Stage / Case | Contract |
| --- | --- |
| Creation scope (`PLURNK_SERVICE_FILE_CREATE_SCOPE`) | Effective scope is `min(hostScope, serviceScope, workspaceScope)` over `none < root < namespace` (default `root`, stored per workspace in `workspace_config`). `none` refuses all new files (`403`); `root` admits absent paths whose lexical and realpath parents stay inside `project_root` or an active `members` definition; `namespace` also admits absent `../` paths. |
| Exclusions & occupancy | Active member exclusions (`!glob`) always refuse creation (`403`). Git-ignored paths refuse creation (`403`) unless explicitly included by a `members` constraint. An existing non-member file on disk refuses creation with `403 path-occupied-by-nonmember`. |
| Atomic incorporation (`source = "create"`) | On proposal acceptance (re-verifying parent realpath against symlink swaps), core writes the file exclusively (`wx`), materializes the `file` entry, and inserts an exact literal `workspace_constraints` pick (`source = "create"` unless already covered by `members`) without running `git add`. If incorporation fails, disk and DB roll back together (`500 creation-incorporation-failed`). `KILL` or ambient disk deletion removes the `source = "create"` pick while preserving explicit `members` rules. |

### §scheme-manifest Scheme Manifest and Entry CRUD

Every scheme class declares a static `SchemeManifest` (`name`, `channels`, `defaultChannel`, `category`, `writableBy`, `volatile`, `modelVisible`, optional `textEditScopes`, `lineAnchors`, `unmanaged`), validated at registration by `SchemeRegistry`.

| Primitive | Contract |
| --- | --- |
| `EntryCrud` (`entries` & `entry_channels`) | `writeEntry` upserts the `entries` row (stamping `workspace_id` and `session_id` for session-owned schemes) and replaces/upserts `entry_channels` inside one transaction, preserving `deep_hash` when a channel's `(content_hash, mimetype)` is unchanged and clearing `deep_hash` (touching `updated_at`) only when representation changes. `deleteChannel` removes one channel and prunes the `entries` row only when no channels remain. |

### §op-methods-op-dispatch Operation Dispatch, Execution Order, and Bulk Targeting

Core executes admitted statements sequentially in authored order within a turn:

| Mechanism | Contract |
| --- | --- |
| Sequential execution & cancellation | Each statement observes the resource and log state committed by earlier statements in the same turn (except `log` `KILL`, which snapshots pre-program log rows so a turn cannot curate its own in-flight receipts): each admitted execution awaits its own `PLURNK_SERVICE_OPTIMISTIC_WAIT_MS` settlement window before the next statement dispatches, reconciling workspace file membership and snapshots before subsequent resource operations. Runtime `plurnk.mcp` mutations update parser executor tags for subsequent statements in the same turn. Aborting the loop signal stops dispatch after the current settled effect and marks the turn `499`. |
| `EDIT` batches & anchor continuity | `@hash` line-anchored `EDIT`s execute live per edit, carrying forward untouched `@hash` line anchors across splices ({§line-anchors}), tolerating `@hash+N`/`@hash-N` offsets, merging verified rendered prefix echoes, and normalizing model-authored `@hash` scopes supplied in `pattern` (with no `range`) onto `range` (`lineMarker`) whenever every `@hash` matches a line anchor published in the workspace (manifesting the canonical `range` call in `ops://`, `log_entries.tx`, and `assistant` `toolCalls` replay while falling through as `pattern` otherwise). Same-turn numeric-range `EDIT`s targeting one resource resolve against the turn-start snapshot and apply atomically bottom-up by start offset so intervening line-count changes never corrupt sibling hunks; any overlapping numeric ranges (or numeric range overlapping an earlier same-turn edit to the same lines) refuse the entire numeric batch with `409 overlapping-edits` and working `@anchor` recovery before any mutation (#1715). |
| Self-targeted model `SEND` normalization | When `origin === "model"` emits a payload-bearing `plurnk.send` targeting its own authority-only `session://<self>` address (`headers === null`, no `actor`), admission normalizes the call before `ops://`, `log_entries.tx`, and `assistant` `toolCalls` replay ({§send}, {§parse-recovery}): to canonical targetless `done` when at least one Open Message is unresolved, the turn contains no sibling operations outside `note` and `log:///` `kill`, and the loop holds zero live child, stream, or sent-message obligations (`> 1` Open Messages then fail `400 send-target-required` with `done` recovery), or to canonical targetless `send` otherwise. |
| Bulk resource targeting (globs) | A glob target on `READ`, `EDIT`, or `KILL` expands against the full unpaged `FIND` match set in deterministic path order, subject to `maxCommands` (`PLURNK_SERVICE_MAX_COMMANDS`). Empty `EDIT`/`KILL` globs produce one `204` receipt. `COPY` and `MOVE` require each glob operand to match exactly one resource (`400 target-cardinality` otherwise). |
| `BARE` inference & `SEND` attachments | `BARE` resolves its prompt (inline body or single-resource target), validates optional `schema` against JSON Schema 2020-12 before opening a `ModelCall` (`400 output-schema-invalid-definition` when malformed), selects the loop's child provider policy (`child_model_route_id`, `PLURNK_MODEL_CHILD`, or parent route), and runs one toolless, historyless inference call (projecting native structured output when `schema` is supplied, validating the JSON response against `schema` or failing `invalid_response` before settling `ModelCall`, and exposing `log:///<L>/<T>/<S>/bare#json`). `SEND` on entry schemes without a `send` handler returns `501`; `SEND` with `attachments: [path]` attaches resolved resource snapshots into durable `message_envelopes`. |

### §scheme-surface Universal READ/FIND Composition and Scheme Guards

Core enforces `manifest.writableBy` before invoking mutation handlers (returning `403` on unauthorized producers) and catches unhandled scheme exceptions as `500` Problem rows.

| Composition | Contract |
| --- | --- |
| Universal `READ` | Resolves the target entry and channel (calling optional `prepareRepresentation` first for on-demand schemes like `http`/`https`), slices line/byte ranges or regex/structural matchers against the stored representation, and projects line anchors and sibling channel token weights. `http`/`https` responses honor shared-cache `Cache-Control`, `ETag`/`Last-Modified` `304` revalidation, and `no-store` / mutation-method provenance. |
| Universal `FIND` | Data schemes inherit standard catalog, regex, structural, FTS (`~query`), and symbol-graph (`&query`) `FIND` after optional `prepareFind` / `prepareRepresentation`. Non-data schemes without `find` return `501`. |

---

## §mimetype Mimetype Contract

`Daemon` owns and disposes the `@plurnk/plurnk-mimetypes` instance ([SPEC](../plurnk-mimetypes/SPEC.md)), exposing detection, binary classification, readable projection, and AST/symbol extraction:

| Boundary | Contract |
| --- | --- |
| Write-time detection vs. projection | Scheme writes resolve mimetypes via `PathMimetype` / `mimetypes.detect` and invoke handlers only to derive a sibling `#readable` Markdown channel when eligible ({§channel-selection}) — never invoking structural queries at write time. |
| Binary classification & source projection | `MimetypeBinary` uses `mimetypes.classify` to govern UTF-8 decoding, binary `EDIT` refusals (`415`), raw byte `READ` slicing ({§binary-parity}), and search exclusion. Binary files with a readable handler (e.g., PDF facts) persist derived Unicode and refresh when `projectionIdentity(mimetype)` changes; over-limit or unprojectable binary sources record `sourceProjection.disposition` (`"input-limit"` or `"unavailable"`) and remain byte-readable. |

---

## §persistent-search-index Search indexing

`SearchIndex` maintains workspace-shared, content-addressed derivations (`derivation_artifacts`, `derivation_fts`, `derivation_symbols`, `derivation_references`) keyed by `deep_hash = SHA-256(content_hash, mimetype, binary_classification, projection_identity)`:

| Invariant | Contract |
| --- | --- |
| Exact channel indexing & deduplication | Derivations index the exact stored channel content in its own coordinate space. Identical `deep_hash` inputs across entries or workspaces build once and attach the shared artifact without touching `entries.updated_at`. Concurrent channel mutations reject stale in-flight derivation attachments. |
| Eligibility & size bounds | `_search-exclusion` excludes binary channels (except HTML/readable text), generated `mcp:///*.json` and `plurnk:///*.json` tool schemas (`reason = "generated-tool-schema"`), lockfiles, minified/bundled assets, and channels exceeding `PLURNK_SERVICE_SEARCH_MAX_BYTES`, recording `disposition = "excluded"` or `"unsearchable"` so maintenance stays exhaustive without re-probing excluded content. |
| Exhaustive warming (`warmWorkspaceDerivations`) | Runs at workspace creation and before model turns (joining any in-flight warm before calling the provider), materializing repository members and streaming `search_progress` notices (`preparing` → `indexing` → `complete`, with `loopId: 0` when workspace-scoped). |

---

## §channels Channel Topology

Every entry in `entries` owns one or more named channels in `entry_channels` keyed by `(entry_id, name)`, each with its own `content`, `mimetype`, token `weight`, `content_hash`, `deep_hash`, and `state ∈ {static, active, passive, closed, errored}`:

| Property | Contract |
| --- | --- |
| Per-channel mimetype & state | Mimetype is a `(scheme, channel)` property; cross-mimetype `COPY`/`MOVE` follows {§network-address}. `state` is lifecycle metadata owned by the scheme (e.g., `exec` transitions `active → closed`/`errored`) and never gates `READ` or `FIND`, which always serve accumulated content. Entries carry no visibility column. |

### §channel-selection Channel Selection and Readable Projections

URL fragments (`#channel`) select channels across `READ`, `FIND`, `EDIT`, `COPY`, `MOVE`, and `KILL`:

| Rule | Contract |
| --- | --- |
| Default vs. named fragment | Fragment-less targets select `manifest.defaultChannel` (`body` for data schemes, `stdout` for `exec`). A `#channel` fragment selects that named channel; `EDIT` with a fragment on a non-existent entry returns `404`, and `plurnk.kill({ path: "path#channel" })` deletes only that channel. Unknown channels return `404 channel-not-found` listing `availableChannels` (and naming the execution stream URI when a `log` execution receipt is addressed with `#stdout`/`#stderr`). |
| `#readable` sibling channel | When an HTML or rich-text source is written or fetched into `body`, core derives its Markdown projection into the sibling `#readable` channel (`text/markdown`), refreshing or removing `#readable` whenever `body` changes. `#readable` is read-only (`400 channel-derived` on `EDIT`, `COPY`/`MOVE` destination, or `MOVE` source; `COPY` from `#readable` is allowed). |
| Decision-time visibility | Catalog `FIND` emits a resource's channel group with the default channel first and non-empty siblings (`#readable`, `#stderr`) beside it; channel-scoped `FIND` matches and ranks in the addressed channel's coordinates (omitting `channel` on match locations only when it is the default channel); and `READ` on a multi-channel entry returns sibling channel token weights in `channels` (e.g., `{"#readable": 420}`). |

---

## Op Surface

Per-op semantics. AST shapes come from `@plurnk/plurnk-contracts`'s `PlurnkStatement`. Engine dispatches by `op`; scheme implements per author contract ({§scheme}).

## §line-anchors Text line anchors

A scheme declaring `lineAnchors: true`, or `textEditScopes: true` with model write authority for the addressed resource, publishes the contracts-owned 5-character base62 anchor token `@xxxxx` on every rendered line (`<line><@xxxxx><content>`) and accepts `<@a>`, `<@a,@b>`, `<@a+N>`, and `<@a-N>` in scope slots ({§matcher-prefix-claims}). Schemes without write authority render `<line>:<content>` without anchor tokens.

```text
hash_input = canonical_target_NFD + "\0" + prev_trim + "\0" + curr_trim + "\0" + next_trim
token      = base62( sha256(utf8(hash_input))[0..4] )   // 5 base62 chars from first 4 bytes
```

- Boundary lines use `""` for missing neighbors; `\r\n` is normalized to `\n` before splitting and trimming.
- If a token matches one line, it resolves to that 1-indexed line ordinal regardless of vertical shift; if 0 lines match, resolution fails `409` `edit-collision`; if 2+ lines match, resolution fails `409` `anchor-ambiguous` with candidate line numbers unless paired with a unique boundary or narrowed by a prior anchor in a range.
- Anchor offsets (`@a+N`, `@a-N`) resolve line `L ± N` after resolving `@a`; out-of-range offsets fail `416`.

## §edit EDIT

```ts
mcp({ server: "plurnk", tool: "edit", arguments: { path: "<target>", range: "<scope>", pattern: "<pattern>", text: "<body>" }, aside: "<aside>" })
```

| Form | Behavior |
|---|---|
| Absent resource (no scope or `"0"`/`"1"`/`"-1"`/`"1,-1"`/`"1,M"`/`"1,1,1,1"`) | Creates resource (`201`) with `body`. Scopes beyond line 1 on empty content fail `416`. |
| Existing resource, no scope and no pattern | Refused `400` (`marker-required-on-existing`); full replacement requires `"1,-1"`. |
| `"L"` / `"L,M"` / `"@a"` / `"@a,@b"` | Replaces inclusive line span `L..M` with `body` (`200`, or `304` when unchanged). Empty body removes the selected lines. |
| `"0"` / `"-1"` | Prepends before line 1 (`"0"`) or appends after the last line (`"-1"`). |
| `"L1,C1,L2,C2"` | Splices exact half-open character span `[C1, C2)` across `L1..L2` ({§text-region}). `"L,1,L,1"` inserts before line `L` using the resource's line separator. |
| Consecutive same-target `EDIT`s in one turn | Validated and applied as one atomic batch against the pre-batch snapshot; overlapping regions fail `409`, and any failure rejects the whole batch. |
| Format validation | When a new or valid resource's mimetype handler rejects the edited content in `validate()` ({§mimetype-handler-contract}), fails `422` (`edit-format-invalid`) without writing or proposing. |

### §edit-pattern Pattern EDIT

An `edit` (`{ path: "<target>", range?: "<scope>", pattern: "<pattern>", text: "<body>" }`) selects matching spans within the canonical source (bounded by `<scope>` when present) and replaces each matched span literally with `body` (no capture-group interpolation):

- **Regex / literal / FTS5 / structural (JSONPath, XPath, `&graph`)**: replaces each matched character region; a glob with metacharacters replaces each matched whole line.
- **Boundary receipt**: reports `matched` count and compacts multi-span receipts to the first (`receipt`) and final (`last`) boundary effects across both synchronous and proposed (`file:///`) schemes.
- **Zero matches**: returns `204` with `matched: 0` and leaves the resource unchanged.
- **Unanchored empty-matching regex**: fails `422` `pattern-empty-match` when a regex matches the empty string at interior character positions (`/a||b/`, `/(?:)/`, `/x*/`), while boundary and lookaround assertions (`/^/`, `/$/`, `/^$/`, `/(?<=...)/`, `/(?=...)/`, `/\b/`) remain valid.
- **Unlocated structural match**: fails `422` `pattern-source-unlocated` without partial writes.
- **Binary target**: fails `415` `binary-edit-unsupported`.

## §read READ

```ts
mcp({ server: "plurnk", tool: "read", arguments: { path: "<target>", range: "<scope>", pattern: "<pattern>" }, aside: "<aside>" })
```

| Form | Behavior |
|---|---|
| Exact target, no scope, no pattern | Returns first page (`PLURNK_SERVICE_PREVIEW_LINES` / `PLURNK_SERVICE_PREVIEW_CHARS`, {§tokenomics}), or the trailing page on `passive` streams ({§stream}). |
| Exact target, `"L"` / `"L,M"` / `"-K,-1"` / `"1,-1"` / `"L1,C1,L2,C2"` | Returns the requested slice (`200`), clamped to the resource end when `L <= total < M` and clamped to `first_line` on negative tail scopes (`"-K,-1"`) over head-rotated streams ({§stream}). Starts past `total` fail `416` (naming the execution stream when reading a bodyless invocation row). Empty resources return `204`. |
| Exact target, `<pattern>` (with optional `<scope>`) | Returns every line touched by a match within `<scope>` at its physical ordinal with line anchors, plus `matched` count and `matches` evidence (`204` when `matched: 0`). |
| Glob / folder target, `<pattern>` (with optional `<scope>`) | Fans out into one exact pattern `READ` receipt per matching resource in `FIND` order (with `attrs.fanout`), or one `204` receipt on the glob when none match. |
| Glob / folder target, no pattern | Fans out into one ordinary preview `READ` receipt per matched resource. |

### §binary-parity Binary parity and byte views

Binary resources participate in `READ`, `FIND`, `COPY`, `MOVE`, and `KILL` without base64 text corruption:

- **Storage & transfer**: DB entries store binary channels as base64 in `content` with their binary `mimetype`; `COPY` and `MOVE` transfer exact bytes (whole, by 1-indexed byte range `<B1,B2>`, by byte- insertion `<B>`, or by regex/glob/FTS byte pattern) across files and entries. Textual anchors (`@xxxxx`) and 4-position character spans on binary targets fail `416`.
- **Media projection vs. byte view (`#bytes`)**: Patternless fragment-less default-channel `READ` on binary media channels (`image/*`, `audio/*`, `application/pdf`, `video/*`, when within `PLURNK_MIMETYPES_BINARY_INPUT_MAX_BYTES`) — unscoped when no `#readable` sibling channel exists, or whole-resource `range: "1,-1"` — projects concise `text/markdown` media facts (`sourceMimetype` preserved, line anchors suppressed) alongside native media capture ({§log-wire-format}); `#bytes`, byte-pattern `READ`s, explicit byte sub-ranges `<B1,B2>`, and non-media or over-limit binaries project one lowercase hex octet per line (`1:89\n2:50...`) with `unit: "byte"` while preserving the source `mimetype`.
- **Binary `FIND`**: searches raw decoded bytes for regex/glob byte runs and never indexes or matches base64 text.

## §log-history-projection The Log

The session log (`log:///<L>/<T>/<A>[/<leaf>]`) is an append-only SQLite ledger (`log_entries`) paired 1:1 with mutable active-context state (`log_entry_projections`):

- **Coordinates**: `L` (1-indexed loop sequence), `T` (1-indexed turn sequence within loop), `A` (1-indexed action sequence within turn). The optional `/<leaf>` suffix names the op or kind (`READ`, `EDIT`, `emission`) and aliases the same row. Foreign session authorities (`log://other/...`) are refused `400`.
- **Immutability & redaction**: Core `log_entries` columns and `log_curation_effects` rows are protected by SQLite triggers and cascade only when containing history is deleted. Before any durable persistence, Packet assembly, fork hydration, or Digest export, URL `username`/`password` and HTTP `headers` values are replaced with `"__redacted__"` while query strings remain visible; packet log rendering omits redacted `headers` entries.
- **Active projection vs. transient feedback**: `active_log_entries` retains stateful mutations (including `200` `log:///` `kill` curations), resource/search observations (including `204` `find`/`read`), `note`s, pending `202` proposals, and `>= 400` outcomes that delivered content, concluded a stateful execution stream or child session, reconciled an interrupted `owner_vanished` crash occurrence, or partially mutated host/store state; `204`/`304` mutation no-ops, stateless `4xx`/`5xx` refusals, syntax errors, turn rails, and provider retry rows initialize (or settle from `proposed`) with `active = 0` and surface once in `## Notices` ({§operation-results}).
- **Direct curation & initialization guard**: `plurnk.kill` (or `plurnk.move` source) on `log:///...` curates active log rows while preserving durable turn-source archives. `_plurnk` `initialization` turn entries (`turns.kind = 'initialization'`) are non-curatable: any selection matching an `initialization` entry refuses atomically with `409 initialization-not-curatable` (`active = 0`, `level: "error"` notice in `## Notices` naming `Turn <L>/<T> session initialization`, zero rows modified, with Turn-`2+` `kill` recovery in `directive` when later turns exist). A `200` `log:///` `kill` initializes `active = 1` and pairs in `emission-history` ({§emission-history}) with a terse count receipt (`retired`, `trimmed`), can itself be retired by a subsequent `log:///` `kill`, and emits a one-turn `log_curated` (`level: "warn"`) notice in `## Notices` only when retiring an unanswered Open Message (`message://<session>/<key>` in `message` and a bare `read` working form in `directive`, advancing `loops.notice_log_cursor` with no follow-up reminder; {§operation-results}).

### §log-kill-scope Scoped curation & readable projection

- **Row retirement vs. line trimming**: An unscoped `plurnk.kill({ path: "log:///<target>" })` (including globs, folder scopes `log:///1/`, brace sets `{READ,NOTE}` and single-item braces `{READ}` / `{N}`, bracketed op leaves `[READ]` / `[READ,NOTE]`, and decimal coordinate brackets `[a-b]`, `[a,b]`, and `[N]` across `<loop>/<turn>/<seq>`) retires matched rows (`active = 0`). A scoped `plurnk.kill({ path: "log:///<L>/<T>/<A>", range, pattern })` folds the selected 1-indexed body lines into canonical merged intervals in `log_entry_projection.folded`. Range `"0,-1"` fails `416` with recovery guidance.
- **Readable projection**: `READ`, `FIND`, `COPY`, and `MOVE` against `log:///` operate on the curated projection in original physical line coordinates—omitting folded lines, pricing only visible lines, invalidating stale search derivations on trim, and decomposing `MOVE` from `log:///` into `COPY` + `KILL`.

### §log-wire-format Wire format, patch, extent & native attachments

- **Packet headings & extents**: Each rendered log row opens with `### log:///<L>/<T>/<A>/<leaf> [(<target>)] · <tokens>`, followed by compact metadata lines (`status`, `range` formatted as `<a,b> of N lines|bytes|resources|match locations`, `trimmed`, `effect`, `change`, `extent`; unpaired non-`NOTE` rows include `aside` when present, whereas `NOTE` rows omit `aside` from metadata).
- **Mutation patch & rewind**: Every settled text mutation on a workspace file records a unified diff in `log_entries.patch` (readable via `#patch`, `404` on binary/patchless rows, preserved across `FORK`). `rewindSession` reverses rooted file patches after the rewind cursor in reverse sequence order before truncating post-cursor session history and reconstructing surviving curation projections.
- **Native media attachments**: When a `READ` targets a media resource (`image/*`, `audio/*`, `application/pdf`) whose modality the route supports, `NativeContent` snapshots the complete original bytes by SHA-256 and attaches the file part beside the `READ` row on every subsequent turn until that `READ` row is `KILL`ed. Routes without the modality receive the text/hex projection only.

### §turn-source-resources Turn sources, emissions & reasoning

Every turn records immutable source evidence in `turn_sources`, addressable across the workspace by session name:

- `ops://<session>/<L>/<T>`: the turn's canonical statement program (`TurnOps.renderEmission` / `PlurnkParser.stringify`), readable on demand via `plurnk.read({ path: "ops://<session>/<L>/<T>" })`. For model inference and session initialization turns with admitted content operations, the engine records one born-folded `_plurnk` announcement row (`### log:///<L>/<T>/<A>/emission (ops://<session>/<L>/<T>)`) before the turn's operations whose frozen body is that canonical program ({§reno}, {§expression-boundaries}, {§parse-recovery}); retained operations replay from that canonical program as structured wire `mcp` `toolCalls` paired with `role: "tool"` results ({§emission-history}). Rejected emission attempts record an actionless `emissionAttempt` row.
- `reasoning://<session>/<L>/<T>`: the turn's final exposed provider reasoning (`204` when the turn had none, `404` when the turn does not exist), shared as the canonical durable reasoning source across `plurnk.read({ path: "reasoning://..." })`, `readLog` / `log/entry` hydration ({§methods-invocation}), and forensic digests. Reasoning is never parsed for operations.
- `note://<session>/<L>/<T>/<A>`: each admitted `NOTE` body or assistant-prose note. All three schemes (`ops`, `reasoning`, `note`) are read-only (`403` on write/kill; model `kill` carries recovery naming `mcp({ server: "plurnk", tool: "kill", arguments: { path: "log:///<loop>/<turn>/<sequence>" } })`), hash-free (`400` on line anchors), indexed for `FIND`, and preserved under local coordinates on `FORK`.
- **`log_entries.attrs` `kind` discriminator (`LogEntryKind`)**: `log_entries.attrs` is an opaque JSON object (`json_type(attrs) = 'object'` in SQLite, {§db-migrations}) whose optional `kind` property belongs to the closed `LogEntryKind` union (`"emission" | "message" | "loop_termination" | "entry_materialized" | "emissionAttempt"` in `@plurnk/plurnk-contracts`), enforced at the TypeScript writer/contract boundary so schema evolution does not require a table-rebuild migration.

### §edit-result-receipt-projection Mutation receipts & reviewer replacement

Every settled text mutation (`EDIT`, `COPY`, `MOVE`) produces a structured `EditReceipt` showing:

- `effect`: `<requested> -> <landed>` line coordinates (with `last` beside the first on multi-span pattern edits), `change: lines -R +I`, `extent: lines before->after`, and `parseIssues` delta when grammar recovery changes.
- `context`: the landed lines plus bounded surrounding context framed with fresh `<line><@xxxxx>` anchors (or a removal window when lines were deleted).
- **Reviewer replacement**: When a proposal is accepted with a reviewer-modified body that differs from the proposed content, the receipt records `disposition: "superseded"` and projects the reviewer's landed replacement as a single effect.

## §copy COPY (engine-orchestrated)

```ts
mcp({ server: "plurnk", tool: "copy", arguments: { from: { path: "<source>", range: "<source-scope>", pattern: "<source-pattern>" }, to: { path: "<destination>", range: "<dest-scope>" } }, aside: "<aside>" })
```

- Reads `source` (sliced by `<source-scope>` and/or filtered by `<source-pattern>`) and writes the selected content or bytes into `destination` at `<dest-scope>` (`201` created, `200` updated, `204` zero pattern matches, `304` no-op, `404` missing source, `403` read-only destination, `409` self-overwrite without scope). Patterns on `destination` fail `400` `pattern-destination-unsupported`.
- **Mimetype & proposal gate**: Cross-scheme and file writes go through the destination scheme's proposal and membership contracts. Copying binary bytes into a known textual destination mimetype fails `415` `mimetype-mismatch`; untyped destinations preserve raw bytes.

## §move MOVE (engine-orchestrated)

```ts
mcp({ server: "plurnk", tool: "move", arguments: { from: { path: "<source>", range: "<source-scope>", pattern: "<source-pattern>" }, to: { path: "<destination>", range: "<dest-scope>" } }, aside: "<aside>" })
```

- Decomposes into destination write followed by source removal: whole-resource `MOVE` (unscoped or `"1,-1"` onto a new/whole destination) deletes/unlinks the source resource and transfers generated membership picks; scoped or pattern `MOVE` removes only the transferred spans/bytes from `source` (using pre-mutation coordinates when `source` and `destination` are the same channel).
- **Proposal ordering**: When `destination` proposes (e.g., a file write), source deletion is deferred until the destination proposal is accepted; rejecting the destination proposal leaves `source` untouched. When `source` proposes (e.g., moving from a file to `workspace:///`), rejecting the source-delete proposal after destination write returns `409` with `destinationWritten: true`.

## §find FIND

```ts
mcp({ server: "plurnk", tool: "find", arguments: { path: "<target>", range: "<scope>", pattern: "<pattern>" }, aside: "<aside>" })
```

- **Target scope**: An exact path inspects that single resource; a trailing slash (`folder/`) or single-segment `*` lists immediate children (summarizing subdirectories as `dir/**` with item counts and token weights); `**` traverses recursively. Path globs support `*`, `**`, `?`, `[...]`, `{a,b}`, and extglobs, resolved strictly within workspace membership.
- **Content matchers**: Glob, regex (with `^`/`$` anchoring each line), JSONPath, XPath (over native or universal deep-JSON/deep-XML projections), and `&graph` symbol queries run against channel content, never against the pathname. Catalog rows include a 256-character `aside` summary (or compact JSON invocation preview / `Tools: ...` server menu for tool docs).

### §find-result-projection Result projection & full-text search

- **Resource mode vs. match-location mode**: A broad target (glob or folder) pages matched resources (`unit: "resource"`), reporting `matchLocationCount` per resource and promoting `region`/`locator` only when `matchLocationCount === 1`; rendered catalog channel objects map `weight` to `tokens` and omit `mimetype` while retaining `sourceMimetype` when projected. An exact target with a content matcher pages flat match locations (`unit: "matchLocation"`) with exact `region`, `locator` (populated from the matcher's structural locator or, when absent on a `region`-bearing match whose candidate has a completed `symbol_defs` derivation, the innermost enclosing symbol definition path `<container>.<name>` / `<name>`), and `matched` evidence. Markerless `FIND` returns the first page (`PLURNK_SERVICE_PREVIEW_LINES`); `"1,-1"` returns all; 3- or 4-position scopes fail `416`.
- **Full-text search (`~query`)**: Queries the persistent SQLite FTS5 index ranked by BM25 with deterministic path tie-breaking, isolated by workspace and literal scheme/authority namespace. Words with inner punctuation (e.g., `inherited-members`, `c++`, `a/b`) rewrite as phrase queries while preserving native FTS5 operators (`AND`, `OR`, `NOT`, `NEAR`, `"phrases"`, `prefix*`); malformed FTS5 syntax returns `400` with the parser diagnostic.

## §send Messaging and turn disposition

SEND AST: `{ op: "send", target: ParsedPath | null, body: SendBody | null, actor?: ExteriorActorInput | null, reply?: boolean | null, wake?: boolean | null, headers?: Record<string, string>, attachments?: string[], lineMarker }`; DONE / FAIL AST: `{ op: "done" | "fail", target: ParsedPath | null, body: SendBody | null, attachments?: string[], lineMarker: null }`.

- **Message:** SEND delivers to an actor (`session://<name>`), a scheme that implements SEND (`https://` POST), or an exact message address (or an explicit list of exact message addresses; message targets never glob). Targetless SEND, DONE, and FAIL select the single published Open Message (and fail `400 send-target-required` when more than one message is open); `done` (`{ target?: "<path>", text }`) and `fail` (`{ target?: "<path>", text }`) complete or decline the selected message(s) (`text` is required in tool schemas and optional in the tolerant parser; `done` with no arguments resolves without speech). A SEND to a non-recipient scheme (e.g., `log://`) is refused `400 send-target-not-a-recipient`; a scheme without SEND returns `501`. On pathless `session://<name>` targets, optional `reply?: boolean` (default `true`) and `wake?: boolean` (default `reply`) select obligating `call` (`reply: true, wake: true`), passive arrival (`reply: false, wake: false`, settling `(message_id, NULL, 200)` on admission without waking or holding sender obligations), or active `cast` (`reply: false, wake: true`, waking without creating an Open Message or sender hold); `wake: false` with `reply !== false` fails `400 wake-required-for-reply`, and `reply`/`wake` on non-session targets fail `400 reply-options-unsupported`. Client-originated SEND targeting a pathless `session://<name>` may carry an optional exterior `actor` (bare ID, authority-only `acp://` / `mcp://` URI, or `{ id, handle?, name? }` profile, normalized onto the calling client's exterior scheme); `actor` on `model`-origin SEND is refused `403 actor-not-allowed`, on non-session targets `400 actor-unsupported`, and on malformed/internal values `400 actor-invalid`.
- **Workflow:** WAIT yields. The loop concludes from resolved messages, settled work, and observed results ({§loop-completion}). NOTE retains memory without parking or creating an observation obligation; KILL names something to cancel or curate.

### §message-completion Reply delivery and message completion

```mermaid
stateDiagram-v2
    [*] --> Enqueued: loop_messages insert (open loop 100 | 102 | 202, log_entry_id = NULL)
    Enqueued --> Enqueued: non-cancelled model loop ends (ordinal > 1 -> status = 100 recovery loop)
    Enqueued --> Settled: loop ends without re-queue (response_id = NULL, status = 499 'DOWN')
    Enqueued --> Received: published in turn packet (log_entry_id != NULL)
    Received --> Settled: DONE / FAIL / SEND+WAIT (response_id = log_entry_rows.id, status = 200 | 499)
    Received --> Settled: loop ends unanswered (response_id = NULL, status = 499 'DOWN')
    Settled --> [*]
```

| Reply verb / monitor | Settlement tuple `(message_id, response_id, status)` | Message obligation |
| --- | --- | --- |
| `SEND` | None (`message_completions` absent unless completed via `WAIT`) | Remains open |
| `DONE` (or `SEND` + `WAIT` without `outputSchema`) | `(id, log_entry_rows.id, 200)` (`ON DELETE SET NULL`) | Completed (`DONE` validates targeted `outputSchema` contracts first; `422 output-schema-invalid` leaves the Open Message unresolved) |
| `FAIL` | `(id, log_entry_rows.id, 499)` (`ON DELETE SET NULL`) | Cancelled (no implicit session/execution cancellation) |
| Non-obligating arrival (`reply: false`) | `(id, NULL, 200)` on admission | Pre-settled (zero `unanswered_messages` or sender `session_obligations.messages`, ignored by `message_completion_outcome`) |
| Loop `'DOWN'` (`loops_settle_mailbox_on_terminate`) | `(id, NULL, 499)` (all sender schemes; zero synthetic rows on ended loop) | Settled on recipient terminal transition ({§loop-completion}) |
| Caller exit relinquishment (`loops_settle_mailbox_on_terminate`) | `(id, NULL, 200)` on caller `200`, else `(id, NULL, 499)` | Unawaited outbound `call` degrades to `cast` when model caller loop exits ({§loop-completion}) |

| Aspect | Rule |
| --- | --- |
| Mailbox sovereignty (explicit `message://...` / UUID targets) | Every explicit message target on a `model` session's `SEND`, `DONE`, or `FAIL` must exist in the workspace (`404 message-not-found` when absent), belong to the calling session (`403 message-not-owned` when owned by another session), and be published in the calling session's log (`409 message-not-published` when still queued in the inbox), while `client` operations journaled in `_plurnk` ({§connection-lifecycle}) may answer any workspace message; backed by `message_complete_on_reply` scoping and `BEFORE INSERT / UPDATE ON message_completions` relational guard triggers (`response.session_id = message.session_id OR response.origin = 'client'`). |
| Targetless SEND / DONE / FAIL | Selects the single published Open Message at dispatch time (`SEND` leaves it open, `DONE`/`FAIL` resolves it), or fails `400 send-target-required` when more than one message is open in `Open Messages`. With none open, routes to the loop's most recent published message when the loop has a single published message or when all published messages share one sender principal (after stripping per-message `/messages/<id>` suffixes on `source`; or succeeds with `repliedTo: []` when an empty `DONE` runs in a loop with zero published messages, or when an empty `SEND`/`DONE`/`FAIL` encounters multiple sender principals), without changing outcomes except when `DONE` supersedes an earlier `499` cancellation on that message in the still-running loop; fails `400 send-target-required` when `SEND`/`FAIL` or a non-empty `DONE` runs in a loop with zero published messages, or when a non-empty reply encounters multiple published messages from distinct sender principals. Never broadcasts or answers unpublished arrivals. |
| Empty & sequential replies | Empty completion replies (`DONE` / `FAIL`) resolve selected messages without inventing speech or erasing an earlier answer. Replies execute and deliver in authored order; the latest explicit completion reply determines each message's outcome. |
| Receipt & history | A successful reply records `repliedTo` (immutable `message://<session>/<key>` addresses answered, or direct exterior target URIs on proactive outbound `send`) and optional `repliedToActors`, remaining recoverable in `message_history` and projecting `repliedToSources` (via `LEFT JOIN message_sources` falling back to literal `repliedTo` URI strings) and deduplicated `repliedToActors` (unioned across `message_sources.evidence.actor` and `rx.repliedToActors`) on hydrated `LogEntry` rows. WAIT, NOTE, asides, and ambient observations are not replies. |
| Latest finished reply | The session's newest delivered reply carrying non-blank text, `rx.attachments`, or validated `rx.data` (`DONE`, `FAIL`, or `SEND` completed via `WAIT`, `response_id IS NOT NULL`, not copied history, {§machine-processes}) recording `completion` `200` or `499` whose `repliedTo` addresses are not exclusively lateral non-parent `session://<peer>` messages; silent payloadless completions (`text: ""`, no `attachments`, no `data`), lateral peer-only completions, response-less `'DOWN'` (`response_id IS NULL`) settlements, and proactive side-channel `acp://<id>` sends never replace `ApplicationOverviewSession.reply` ({§application-session-observation}), while deleting a cross-session responder session sets `response_id = NULL` (`ON DELETE SET NULL`) and preserves `status`. |
| Structured `outputSchema` validation (`DONE`) | When any Open Message targeted by `DONE` carries `evidence.outputSchema`, `DONE` validates `data` (or strict JSON parsed from `text`) against every targeted schema (`Validator.validateOutputSchemaInstance`): empty bodies, invalid JSON, or schema violations fail `422 output-schema-invalid` (`target`, `schemaPath`, optional `issues`, and `done({ target, data: {} })` recovery) while leaving the Open Message unresolved in `## Open Work`; valid payloads settle `200`, persist formatted JSON and `attrs.data`, project `log:///<L>/<T>/<S>/done#json`, `ops://<session>/<loop>#json`, and `session://<session>#json`, and expose `data` on `readMessages`. Open Messages carrying `outputSchema` are excluded from `SEND` + idle `WAIT` auto-completion so interim progress speech never bypasses schema validation. |
| Loop answer (`ops://<session>/<loop>`) | READ resolves to the latest nonempty reply body to the loop's starting message (with `#json` when that reply settled structured JSON). A failed terminal takes precedence and retains its exact Problem. Running without a reply returns `425`; concluded without speech returns `200` empty body. |

### §loop-completion Loop completion, obligations, and WAIT disposition

A model loop concludes only when all messages have explicit completion replies, every held child and open stream (`session_obligations` / `loop_obligations`) has settled, and every required result has crossed a packet boundary. Every fired operation except SEND, DONE, FAIL, NOTE, WAIT, and successful KILL requires a subsequent packet before completion. When all messages are resolved but new results require another packet, the engine emits `All Open Work resolved; <X> unread log <receipt|receipts> delivered above. Respond with no tool calls (or only a note) to conclude.` (singular `receipt` when `X === 1`, plural `receipts` otherwise, counting unread non-held receipts across turn-local actions, closed streams, and child terminations).

When any loop crosses into a terminal status (`200 | 413 | 429 | 499 | 500 | 504 | 508`), `loops_settle_mailbox_on_terminate` settles its mailbox atomically inside SQLite (#1467):

1. **Unreceived follow-up re-queuing**: If the session has `origin = 'model'` and the loop did not end by cancellation (`terminated_by IS NOT 'cancel' AND sequence > cancelled_through_sequence`), unreceived follow-up arrivals (`ordinal > 1 AND log_entry_id IS NULL`) move in arrival order (`ordinal = 1..k`) onto a `status = 100` recovery incarnation (`orphan_source_loop_id = loop.id`), preserving `model_route_id`, `child_model_route_id`, `effort`, and `max_turns`.
2. **Caller `'DOWN'` monitor notification**: For every remaining unanswered message whose `source` names a live external `session://<caller>` in the workspace, SQLite inserts one `reply` row into `ambient_events` (`op = 'fail'`, `status_rx = 200`, `state = 'resolved'`, `rx = { status: 200, repliedTo: [key_path], completion: 499 }`, `attrs = { kind: 'reply', messageId }`, body `Loop <N> ended with status <S>; this message was not answered.`), atomically advancing the caller's `wake_revision` via `ambient_child_wake_revision` and projecting `invocation` and `answering` coordinates ({§methods-invocation}) without writing synthetic log rows onto the ended loop.
3. **Universal `'DOWN'` completion, caller exit relinquishment, & relational guards**: Every remaining row in `unanswered_messages` on the ended loop (across all sender schemes: `session://`, `acp://`, `schedule://`, or unattributed) settles as `(message_id, NULL, 499)` in `message_completions`, and when a `model` session loop terminates, every remaining unanswered outbound message sent by that loop (`message_senders.sender_loop_id = loop.id`, excluding a direct child's initial `ordinal = 1` task) settles as `(message_id, NULL, 200)` on `200` conclusion or `(message_id, NULL, 499)` otherwise while preserving the delivered message in the recipient's inbox and log. Baseline and migration `RAISE(ABORT)` triggers (`loop_messages_open_loop_only`, `loop_messages_rehome_open_loop_only`, `message_completions_terminal_loop_retained`, `message_completions_same_session_insert`, `message_completions_same_session_update`) reject inserting or re-homing messages onto terminal loops, reject deleting `message_completions` rows while their message and terminal loop still exist, and reject cross-session `response_id` bindings.

| Condition, in evaluation order | Outcome |
| --- | --- |
| Session/loop already terminal or administrative program | Preserve terminal result, or finish administrative transaction without adjudicating model obligations. |
| New unpublished message | Continue; publish in the next packet. |
| Fresh operation/parser failure or incomplete emission (no WAIT, or after empty WAIT) | Continue before any automatic parking. |
| Authored WAIT closing a quiescent `202` obligation knot | Refuse `WAIT` (`seconds > 0`) with `409 deadlock-detected` (`cycle: ["session://...", ...]`, continuing at `102`) when every reachable session across supervision (`sessions`) and unanswered outbound `send` (`messages`) edges (or, when the caller holds zero outgoing obligations of its own, across live workspace sessions waiting on its published Open Messages) is parked at `202` with zero independent progress sources (`100`/`102` loops, open streams, undecided proposals, unpublished waking arrivals, or unobserved completions) and out-degree $\ge 1$. |
| Authored WAIT and live work | Park the loop (`202`); message arrival, child/stream/correspondent settlement, or wait expiry wakes it ({§session-wait-timing}). |
| Authored WAIT with delivered reply SEND, results observed, no live work | Complete remaining published Open Messages with the turn's latest reply SEND and conclude ({§message-completion}). |
| Authored WAIT with explicit positive `seconds`, unresolved Open Messages, results observed, no live work, and no turn failure | Park the loop (`202`) for `seconds`; message/schedule arrival or timer expiry wakes it without auto-completing Open Messages ({§session-wait-timing}). |
| Any unresolved message, or unobserved results/failures/conclusions | Continue to the next packet (empty turns receive {§outside-text} recovery). |
| All messages resolved and results observed, supervised live work (`sessions` or `streams`) remains | Join supervised live work via the bounded park; replies remain delivered. |
| All messages resolved, results observed, no supervised live work | Conclude with the aggregate message outcome ({§message-completion}), relinquishing unawaited outbound `send` reply obligations. |

External cancellation records `terminated_by = 'cancel'` ({§methods}) and prepends a cancellation marker in COLLECT and termination deltas; engine failure terminals (**500**, **508**, {§engine-rails}) and model terminals keep `terminated_by = NULL`.

### §outside-text Assistant prose, empty turns, and terminal evidence

| Construct | Rule |
| --- | --- |
| Non-empty `assistant.content` | Stripped of echoed log headings and lowered unconditionally into a leading `NOTE` statement (`plurnk.note`), frozen in the emission ({§turn-source-resources}) and replayed in `assistant` `toolCalls` ({§emission-history}). When a continuing (`102`) turn performs only `note` operation(s) while Open Messages remain unresolved, emits an informational (`level: "info"`) `open_messages_unresolved` `engine:turn` notice (`message`: ``Only `note` performed; Open Messages remain unresolved.``, `directive`: `mcp({ server: "plurnk", tool: "done", aside: "...", arguments: { text: "..." } })`) ({§operation-results}, {§diagnostic-observation}). |
| Empty turn (no content OP) | When `assistant.content` is empty, zero `toolCalls` were emitted, and messages remain unresolved or completion is disallowed, counts one progress strike ({§engine-rails}) and records `422 The turn performed no operation.` ({§operation-results}, {§diagnostic-observation}), naming `mcp({ server: "plurnk", tool: "done", aside: "...", arguments: { text: "..." } })` in `recovery` when an Open Message remains unresolved. |
| Terminal evidence (`unconcluded`) | If a failed terminal's last inference turn performed no authored operation and kept text, Problem Details carries `unconcluded: "ops://<session>/<loop>/<turn>"` citing that emission without re-sending or softening the terminal. |

## §exec Executions

AST: `{ runtime, target, body: string | null, lineMarker }`. Execution refuses a non-null scope (`400 scope-unsupported`, {§exec-lifetime}).

### §exec-target-routing Target routing, scratch realization, and registry resolution

The engine routes unconditionally to `exec`, resolves `runtime` from the workspace snapshot at dispatch (installed base plus {§module-lifecycle} overlays; unknown tag `400`, unavailable probe `501`, configuration failure `503` {§configuration-repair-path}), validates the runtime invocation or tool registry ({§executor-discovery}) before effect admission, and prepares arguments under {§executor-contract} using `project_root` (or daemon cwd when headless) as default `cwd`.

| Target / Condition | Outcome |
| --- | --- |
| `script` target: file / directory + body / directory alone | Runs the file / uses directory as `cwd` for inline body / refused `400 target-not-a-program`. |
| Absent path on `script` target | Refused `400 target-not-found` (`No *runtime* script or tool exists at '*target*'.`, {§diagnostic-observation}), naming another executor's tool (`toolRuntimes`) or another executor (`` `python3` is its own executor. ``) in `recovery` when applicable. |
| Bare shell command naming another runtime's tool | Exits 127 and records `404 program-is-a-tool` (`exitCode: 127`, `toolRuntimes`, `tool`); unknown programs keep `200` with `exitCode: 127`. |
| `plurnk:///*` or `mcp:///*` target | Refused `400 target-is-documentation` before realization. |
| Non-stream path in `exec:///` or executor scheme (`sh:///daemon-env`) | With body, runs targetless; without body, refuses on source read. Wrong-runtime or `<runtime>:///<id>` stream id on KILL/input names actual `exec:///<runtime>/<id>` in recovery. |
| `resource` target realization | Native file from {§scheme-operation-dispatch} runs in place; any other resource/channel materializes an exclusive `0600` file under `PLURNK_SERVICE_EXEC_SCRATCH` (`0700`, or `0710` for `PLURNK_EXECS_SPAWN_USER` traversal when created as root with `0600` file ownership granted to that spawn account; default `$XDG_RUNTIME_DIR/plurnk` or `tmpdir()`; relative value fails boot; uncreatable dir refuses `400 scratch-unavailable`) for the run's lifetime. |

### §exec-lifetime Execution lifetime, effect admission, and concurrency

| Mechanism | Rule |
| --- | --- |
| Loop-bound stream lifetime | Every started stream is bound to its loop and reaped on loop terminal except `202` ({§notifications}), on explicit `plurnk.kill` ({§stream-control}), or on client operation cancel/shutdown ({§connection-lifecycle}), escalating polite signal to `SIGKILL` after `PLURNK_SERVICE_EXEC_KILL_GRACE_MS`. |
| Effect admission (`EffectPolicy`) | `PLURNK_SERVICE_EFFECT_HOST`, `_READ`, and `_PURE` map each declared effect to a `ProposalPolicy` (`review`, `accept`, or `reject`; {§proposal}, {§proposal-disposition}, {§http-manifest}); `accept` settles immediately (except `origin=_plurnk` `host`, or `origin=model` `host` when a standing `reject_always` rule or the workspace's host-effect burst circuit breaker applies), `reject` vetoes immediately (`policy_veto`), `review` enters the proposal lifecycle, and invalid values fail boot. Initiating turns apply {§session-causal-admission} to their started streams. |
| Workspace concurrency | Bounded by `PLURNK_SERVICE_EXEC_CONCURRENCY` (empty defaults to `availableParallelism()`; `-1` unbounded; FIFO per workspace). Admitted runs create entry, channels, and subscription immediately, returning `200 { outcome: "started" }` or `202 { outcome: "queued", executionsAhead }`. Queued `kill` cancels via {§stream-control}. |
| Turn-hold (`PLURNK_SERVICE_EXEC_HOLD`) | Holds cycle until stream conclusion up to `PLURNK_SERVICE_EXEC_HOLD_MS` (fail-open) for listed `<runtime>` or `<runtime>:<effect>` selectors. |

### §exec-stream Stream surfacing and page bounds

| State / Aspect | Rule |
| --- | --- |
| `active` stream | No Log row; `## Open Work` reports timing and channel growth ({§child-orientation}). Explicit READs carry `terminal: false`. |
| `terminal` stream | One `origin=_plurnk` page READ per non-empty channel (leading page for `application/json` and `*/*+json` channels, trailing page for other channels; or one bodyless row on the default channel if all channels are empty), carrying `terminal: true`, any `exitCode`, any variable names admitted from `$PLURNK_ENV` on the primary channel row (`env: ["NAME"]`), and empty sibling counts (`channels: {"#stderr": 0}`). |
| Page bound & failures | Unrequested stream conclusion delivery is bounded by the leading retrieval page (`BodyPreview.select`) for structured JSON channels (`application/json`, `*/*+json`) and the trailing retrieval page (`BodyPreview.tail`, {§packet}, {§executor-results}) for all other channels, with an atomic per-subscription cursor. A failed execution attaches its Problem to the default (or first landed) channel row so `## Notices` gets one notice ({§operation-results}). Deleted channels owe no observation; KILL on a terminal stream returns `204` with `terminalStatus` ({§stream-control}). |
| Conclusion summary | `stream/concluded` ({§notifications}) formats `<addr> completed (exit N); <ch>=<B> bytes` or the lowercase Problem title for clients. |

### §execution-output-identity Workspace entries, auto-names, and command environment

| Surface | Rule |
| --- | --- |
| Workspace entries & output | Every entry belongs to one workspace `(workspace_id, scheme, authority, pathname)` ({§scheme-operation-dispatch}). Each execution claims an 8-hex path under its runtime segment (`exec:///<runtime>/<8-hex>`, e.g., `exec:///sh/ab3d5678`) in the workspace commons; deleting a producer session keeps its output. Stored output stays readable when an attachment is disabled or removed, while live control/input binds the workspace resource and wakes the initiating session. |
| `entry()` sink ({§executor-output-address}) | Publishes textual, binary ({§binary-parity}), or HTTP-materialized ({§scheme-operation-dispatch}, {§http-lifecycle}) resources under `<invocation>/resources/` with one runtime `EDIT` row ({§env-delta}). |
| Session & workspace names | Unnamed sessions allocate 8 random lowercase hex chars (`session://ab3d5678`). Workspace names are unique non-empty strings refusing digit-only (`[0-9]+`), ill-formed Unicode, or `.`/`..` segments (`400 name-invalid`). Creating a workspace with a `projectRoot` and no explicit `name` reuses an existing workspace for that `project_root` ({§methods-workspace-create}) and otherwise defaults the initial name to `projectRoot` with daemon home abbreviated to `~` (matching `projectLabel` / `project_label`); headless unnamed workspaces draw 5 alphanumeric chars with at least one letter from the base62 alphabet ({§line-anchors}). |
| Command environment | Layers: filtered ambient host (`(PLURNK_SERVICE_EXEC_ENV_INHERIT ∪ PLURNK_SERVICE_EXEC_ENV_INCLUDE) \ PLURNK_SERVICE_EXEC_ENV_EXCLUDE` over HostPaths-projected `HOME`/XDG {§host-path-layout}) plus non-reserved runtime env files across `PLURNK_SERVICE_ROOTS` (`<project>/.agents/.env`, `$XDG_CONFIG_HOME/plurnk/env`, `$XDG_CONFIG_HOME/agents/.env`, `~/.agents/.env`, and `$XDG_CONFIG_DIRS/{plurnk/env,agents/.env}` when `system` is selected, always excluding `PLURNK_*` and provider API key vars) → workspace `env` (`env:///NAME`) → session `env` (`env://<session>/NAME`; {§env-functionality}, {§configuration-repair-path}) → per-spawn `$PLURNK_ENV` scratch file (`0600`, `KEY=VALUE` lines ingested on settlement into workspace scope for `_plurnk` or session scope for model sessions, refusing reserved names). Each spawn records provenance for the digest; MCP launches use {§module-seam-slices} and {§mcp-module}. |

## §proposal Proposals and client interactions

When a side-effecting op returns `202` (e.g., `host` execution {§exec} or member file EDIT {§membership}), the engine writes `log_entries.state = 'proposed'` (withheld from packets and `log/entry` until resolved), registers a waiter keyed by `logEntryId`, and pauses `dispatch` until resolved ({§methods}, {§acp-proposal-resolve}, {§proposal-disposition}). {§engine-rails} observes the resolved status, never the provisional `202`.

- **Timeout, loop abort & graceful restart:** Empty `PLURNK_SERVICE_PROPOSAL_TIMEOUT_MS` waits indefinitely for its reviewer; a positive millisecond value synthesizes `cancel` (`outcome: "timeout"`); any other explicit value fails at the lifecycle owner. Loop abort (timeout, `cancelLoop`, `cancelSession`, session `KILL`) settles held proposals as `cancel` with the abort reason. Graceful daemon shutdown parks (`202`, `wait_poll_at = NULL`) a loop awaiting an undecided `review` proposal while keeping its open inference turn and `state = 'proposed'` row intact; boot rehydrates the waiter so a subsequent `resolveProposal` wakes the loop and resumes the turn from that statement (whereas ungraceful `102` crashes or post-decision crashes before apply completion settle `500 owner_vanished` without replay, {§session-causal-admission}).
- **Decision evidence:** Each proposal commits at most one immutable decision record (`accept`/`reject`/`cancel`, resolver identity, timestamp, body override, outcome) before application, and when `ProposalResolution.resolvedBy` (`ExteriorActorProfile`) is supplied by an authenticated exterior adapter, stamps `resolvedBy` onto the settled operation result (`log_entries.rx`) and `loop/gate-settled` notification; a second resolution returns `409 proposal-not-pending`. Restart marks interrupted application uncertain without replaying ({§session-causal-admission}).

| Decision | `state` | `status_rx` | Default `outcome` | Effect |
| --- | --- | --- | --- | --- |
| `accept` | `resolved` (or `failed` if apply ≥ 400) | applied status (or `200`) | — (`apply_failed` on unnamed failure) | Runs scheme `applyResolution` (`410 handler-unavailable` if missing). |
| `reject` | `failed` | `400` | `rejected` | None; Problem carries forensic `outcome` and harness settlement recovery when applicable. |
| `cancel` | `cancelled` | `499` | `loop_aborted` | None; loop or deadline abandoned the wait. |

### §proposal-projection Proposal projection and client interactions

| Surface | Contract |
| --- | --- |
| `ProposalProjection` | Derived once from the durable proposed row and loop for both `loop/proposal` and `pendingProposals()` ({§methods}): identity (`id`, `session_id`, `loop_id`, `turn_id`, `op`), `session` ({§path-syntax}), `coordinate` `L/T/S` ({§methods-invocation}), optional `expiresAt`, `target` (`attrs.proposalTarget` or row target), `body`, `attrs`, `owner` ({§session-ownership}), `disposition`, and ACP v2 `subject`. Malformed durable fields terminalize the row `500 policy_failed`. |
| `ClientInteractionRequest` ({§provider-request-accounting}) | Inserts a pending-only `client_interactions` row paired with a live process-local waiter (stamping `target_actor` / `ClientInteractionProjection.targetActor` when exactly one unique non-default causal exterior actor is open on the loop or inherited by a child session, and `NULL` / omitted when unattended or when multiple distinct exterior actors are open), published via `loop/interaction` and reconnect discovery. Resolution (`accept` with schema-validated `content`, `decline`, or `cancel`) validates against `requestedSchema` (`400 interaction-response-invalid` keeps the request pending) before deleting the row and releasing the waiter once. Ephemeral `mcp_input_required` interactions abort with their owning protocol request on shutdown or restart, whereas `question` interactions on parked (`202`) loops paired with their `exec:///plurnk/<id>` output entry (`$.interactionId`) survive graceful restarts ({§question-tool}, {§session-causal-admission}). |

### §proposal-disposition Proposal disposition, authority, and precedence

| First applicable condition | Disposition |
| --- | --- |
| Runtime bookkeeping (reference publication, audit narration) | `reject`, `runtime_bookkeeping` (never acquires approval authority) |
| Effective `ProposalPolicy` (`loops.proposal_policy` ?? `sessions.proposal_policy` ?? `workspace_config[PLURNK_SERVICE_PROPOSALS]` ?? `PLURNK_SERVICE_PROPOSALS`, {§proposal-and-model-contracts}) is `reject` | `reject`, `policy_veto` |
| Model operation with standing workspace `reject_always` rule (`workspaces.settings.permissions`, {§operator-config-workspace-settings}, {§acp-proposal-resolve}) | `reject`, `reject_always` |
| Model `host`-effect operation that would auto-accept (`PLURNK_SERVICE_EFFECT_HOST=accept`, effective `ProposalPolicy=accept`, or standing `allow_always`) while the workspace's host-effect burst circuit breaker (`PLURNK_SERVICE_HOST_EFFECT_BURST_MAX` within `PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC`, or active `workspaces.settings.hostBurstTrippedUntil`) is tripped | `review` when owner declares `request_approval`; else `reject`, `host_effect_burst_exceeded` |
| Effective `ProposalPolicy` is `accept` (or model `host`-effect under `PLURNK_SERVICE_EFFECT_HOST=accept`) | `accept` |
| Effective `review`, client operation ({§connection-lifecycle}) | `accept`, `client_operation` |
| Effective `review`, standing workspace `allow_always` rule | `accept`, `allow_always` |
| Effective `review`, owner declares `request_approval` | `review` (presented only to matching owner; client YOLO resolves via normal accept) |
| Effective `review`, owner has no reviewer | `reject`, `no_review_channel` |

When `PLURNK_SERVICE_HOST_EFFECT_BURST_MAX >= 1` (`-1` disables by default), once `MAX` automatically approved model `host`-effect operations execute in a workspace within `PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC`, the next auto-accepting model `host`-effect operation trips the workspace breaker: core persists `workspaces.settings.hostBurstTrippedUntil = now + PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC`, emits one `host_effect_burst_tripped` `warn` Notice (`source: "engine:proposals"`), and suspends automatic approval to `review` (or `reject` `host_effect_burst_exceeded` when unattended). Held proposals never auto-execute when `hostBurstTrippedUntil` expires; expiry after `PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC` without a human `reject_always` rule clears the temporary workspace lockout so subsequent operations evaluate under `MAX / WINDOW_SEC` again, while any explicit human proposal resolution (`accept` or `reject`, `resolver !== "_plurnk"`) clears `hostBurstTrippedUntil` and resets the rolling window immediately. Automatic settlement precedes observational notification; invalid configuration fails at the proposal boundary ({§configuration-repair-path}).

---

## §stream Stream Model

Streams are static content at turn boundaries: chunks accumulate as they arrive into line-aligned SQLite segments (`entry_channel_segments`, split at `PLURNK_SERVICE_STREAM_SEGMENT_BYTES`, default `65536`) under named channels (`content`, `mimetype`, `weight`, `state`, `first_line`, `lines`, `retained_bytes`, {§channels}) with no static character-length ceiling. Automatic FIFO head-segment rotation (`PLURNK_SERVICE_RETAIN_STREAM_BYTES`, `PLURNK_SERVICE_RETAIN_STREAM_MS`, and {§storage-quota} pressure eviction) trims sealed head segments while advancing `first_line` monotonically so forever streams run indefinitely with $O(\text{window})$ `READ` slicing (`416 range-not-satisfiable` when positive line scopes address evicted lines `< first_line`; negative end-relative tail scopes `"-K,-1"` clamp cleanly to `first_line`) and shifted 1-based line coordinates across `READ` and `FIND`. Markerless `READ` on a `passive` stream returns its trailing preview page (`PLURNK_SERVICE_PREVIEW_LINES`). The Log records only lifecycle transitions (`102`, `200`, `499`, `5xx`) and coalesced passive deltas ({§env-delta}), never per-chunk rows. Channel writes emit `stream/event` notifications ({§notifications}) for client waterfalls.

| Stream kind (`state`) | Producer, lifecycle, and model posture |
| --- | --- |
| Active (`active`) | Opened by a session or execution via `subscriptions.open()` (`102 Processing`, {§subscriptions}); holds an open obligation that wakes or settles the owning loop on `close()` and settles `500` on daemon restart. |
| Passive (`passive`) | Published externally via `ApplicationPort.appendPassiveStream` / `closePassiveStream` ({§application-session-observation}), ACP `stream.append` / `stream.close` ({§acp-action-binding}), `DaemonModule`s, or continuous MCP resource watches ({§mcp-open-work}) under the producer's own external `<scheme>://[/<authority>]/<pathname>[#<channel>]` namespace (`400 invalid-stream-target` / `scheme-not-passive-stream` on invalid or reserved schemes; `507 quota-exceeded` over storage quota). Dynamically projects `<scheme>:///` as a read-only workspace data scheme (`writableBy: []`, excluded from `FORK`), holds no `StreamSubscription` or quiescence blocker ({§service-quiescence}), survives cold daemon restarts intact without re-registration, and records idle growth via coalesced {§env-delta} without waking idle sessions. |

### §subscriptions Subscriptions and finalization

- **Registration & causal resource:** Streaming `READ` returns `102 Processing` and opens a `StreamSubscription` via `subscriptions.open()`, binding one active subscription per entry in the entry's workspace. SQLite stores durable subscription identity and causal `source`; `LiveSubscriptions` holds the process-local `SubscriptionHandle` for coalesced cancellation, turn-scoped reap, and shutdown. Scoped log curation ({§log-kill-scope}) never cancels a subscription.
- **Finalization:** `close(result, summary?, channelResults?)` atomically closes the subscription row, installs each channel's terminal `producerResult` and derived state, releases the live handle, emits pending stream announcements before `loop/terminated` ({§notifications}), and wakes the session. Concurrent closes coalesce; committed closes are idempotent. Process restart settles orphaned open `active` rows as `500` interruption ({§session-causal-admission}) while leaving `passive` channels intact.

### §stream-control Stream control and writes

- **Cancel / Kill:** Address granularity governs `plurnk.kill` on `exec:///` ({§exec-lifetime}): targeting the whole execution address (`exec:///<runtime>/<id>`, no fragment, `range`, or `pattern`) aborts an active subscription or queued execution (leaving output readable) and returns `204` with `terminalStatus` (initializing `active = 0` and surfacing once in `## Notices`, output remaining readable) when already terminated; targeting a narrower output scope (`#channel`, `range`, or `pattern`) refuses `409 stream-active` while live (showing the whole-address stop form) and deletes or trims that channel once terminated (pruning the channel when emptied and deleting the entry row once its last channel is removed, returning `{§edit-result-receipt-projection}` on range/pattern trims and triggering immediate orphan GC under storage pressure, {§storage-quota}). An unknown address or missing channel returns `404` ({§execution-output-identity}); addressing an external passive stream returns `403 passive-stream-read-only`. When the holding session itself asks to stop an active stream via model `kill`, the subscription settles `200` (preserving any `exitCode`) rather than `499`, adding nothing to `## Notices` ({§operation-results}). External/peer `kill`, loop/session teardown, and daemon stop keep `499`.
- **Stream writes:** `EDIT` or `SEND` on `wss://` sends a text frame through the active owner; external passive streams are strictly read-only to models (`403 writer-forbidden` on `EDIT` / `MOVE`, `201` as a `COPY` source); other stream writes (`SEND`, exec stdin) follow the scheme contract ({§op-methods-op-dispatch}).

---

## Storage Model

### §db-durability Connection durability and SqlRite persistence

Every daemon database access goes through package-owned SqlRite statements (`node:sqlite` in WAL mode with `STRICT` tables; direct `node:sqlite` imports are restricted by {§lint-gate} to closed-DB catalog witnesses). `PLURNK_SERVICE_SQLITE_SYNCHRONOUS` (`FULL`, `EXTRA`, `NORMAL`, `OFF`), `PLURNK_SERVICE_SQLITE_TIMEOUT_MS` (`>= 0`), `PLURNK_SERVICE_SQLITE_READERS` (`>= 0`), and `PLURNK_SERVICE_SQLITE_WORKER` (`1` = Worker-isolated writer, `0` = in-thread async facade requiring `PLURNK_SERVICE_SQLITE_READERS=0`) apply before migrations or `INIT`; invalid values or combining `PLURNK_SERVICE_SQLITE_WORKER=0` with `PLURNK_SERVICE_SQLITE_READERS > 0` fail `config check` and database admission. `report:sql <database.db> [specimens.json]` plans `PREP` statements and measures read specimens against a private snapshot ({§share-packet-names}) without migrating or mutating the source DB. SQL owns render queries, path-collision guards, model-call/provider-request lifecycle constraints, 1-based sequence issuance, and entry-vs-log integrity; TypeScript owns status bubbling, tokenization ({§tokenomics}), provider dispatch/accounting, scheme/stream execution, and extension loading ({§extension-discovery}).

### §db-migrations Schema baseline, migrations, and validation topology

| Concern | Rule |
| --- | --- |
| Baseline & migrations | `migrations/041_baseline` forms the re-founded 13.0.0 support-floor baseline (`user_version = 41`, witnessed structurally by `sessions.capability_scope`, {§session-capability-scope}, {§acp-overview}, {§content-store}, {§storage-quota}, {§log-history-projection}, {§stream}, {§message-completion}, {§loop-completion}, {§service-quiescence}, {§operator-config-workspace-settings}, {§execution-output-identity}), advanced in place by `migrations/042_aoe_tenancy_and_module_entries` (`user_version = 42`: monotonic `sessions_capability_scope_monotonic` trigger forbidding widening to `NULL` while permitting attenuation, `sessions.visibility`, `client_interactions.target_actor`, and keyed `workspace_module_entries`). Released migrations are frozen; shape changes add a new versioned file with upgrade coverage from the support floor. Pre-floor, newer-release, or mismatched databases refuse open naming both schema versions read and non-destructive remediation guidance. |
| Process triggers (`INIT`) | Row-writing triggers live in `-- INIT: <name>` blocks alongside their statements (`DROP TRIGGER IF EXISTS` + `CREATE TRIGGER`), running on the writer after `MIGRATE`. Baseline migrations hold only schema and `RAISE` guard triggers. |
| Validation topology & identity | SQL CHECK constraints and guard triggers enforce storage invariants once, matching JSON Schema gates at `Results` and `Validator`. Daemon-wide entity and event integer IDs advance strictly monotonically past high-water marks recorded in `entity_sequences` across workspace/session deletions (`*_advance_sequence` process triggers reject deleted-tail reuse). Every entry has non-null unique identity `(workspace_id, scheme, authority, pathname)` cascading on workspace delete; namespace schemes use `authority = ""`, file members use `scheme = "file"`. |
| Indexes & columns | Every FK column checked by delete/cascade/update is indexed, no `PREP` query scans a growing table unless whole-table by design, every explicit index has a query-plan, FK, or uniqueness owner (such as `log_entry_rows_emission_turn` enforcing at most one `attrs.$.kind = 'emission'` row per `turn_id` under {§turn-source-resources}), and every table column is referenced by at least one runtime SQL statement, view, or trigger. |

### §content-store Content store, retention, and space reclamation

| Mechanism | Rule |
| --- | --- |
| Content interning | `contents` is the single service-wide SHA-256 text store: `entry_channel_rows` and `entry_channel_segments` (`PLURNK_SERVICE_STREAM_SEGMENT_BYTES`) store active, passive, and settled multi-segment streams across line-aligned chunks and expose channels through the `entry_channels` view and its `INSTEAD OF` triggers ({§stream}), `turn_section_items` interns rendered packet blocks by `content_id` ({§packet}), and `turn_source_rows` and `log_entry_rows` intern `turn_sources.content` and `log_entries.tx`/`rx`/`patch` into `contents` behind the `turn_sources` and `log_entries` views and their `INSTEAD OF` triggers (#1445, #1695). `derivation_fts` indexes `derivation_texts` via `_entry-fts.sql`. |
| Retention policy | `Retention` applies daemon-wide count/age bounds (`PLURNK_SERVICE_RETAIN_PACKET_*`, `_RESPONSE_*`, shipped at 200 completed turns / 7 days; `-1` disables a bound for full forensic retention; tightened to `PLURNK_SERVICE_RETAIN_PRESSURE_TURNS`, shipped at 16, during quota-pressure auto-reclamation or `service.storage.reclaim` while pressured, {§storage-quota}) across completed turns' `turn_sections` (dropping `turns.packet` `assistantReplay` once sections retire) and settled logical calls' response/request payloads (preserving any `assistantRaw.wire` replay continuity metadata onto `turns.packet` before deleting `model_call_responses`, plus call metadata, accounting, and canonical history), evicts cold reproducible search `derivations` (`deep_hash = NULL` across `entry_channel_rows`, `log_entry_rows`, and `turn_source_rows` inside the {§matcher-dispatch} idle critical section) during quota pressure/exceeded auto-reclamation (never when unlimited; proactive background `SearchIndex` warming is suppressed while pressured and transparently re-derived on demand for `~` / `&` queries, #1712), purges oldest-killed retired (`active = 0`) log-row payloads (`tx`/`rx`/`patch`/`native_content_hash`) and completed-turn unreferenced `ops`/`reasoning` `turn_source_rows` from the hidden recycle bin (`payloads_purged_at`, pointing content FKs to the shared empty row) only when a hard physical quota ceiling forces reclamation (never when unlimited; reading a purged `log:///` or `ops://`/`reasoning://` coordinate returns deterministic `410 payload-purged`, #1713), trims sealed stream head segments (`PLURNK_SERVICE_RETAIN_STREAM_BYTES`, `PLURNK_SERVICE_RETAIN_STREAM_MS`, shipped at 64 MiB / unbounded age; `-1` disables a bound) while preserving the tail segment and advancing `first_line` ({§stream}), and collects unreferenced contents, derivations, FTS text, and native snapshots (held across active operations via {§matcher-dispatch}). Invalid policy withholds retention and conversion with a configuration notice ({§configuration-repair-path}). |
| Space reclamation & shutdown | `PLURNK_SERVICE_AUTO_VACUUM` (`incremental` or `none`) converts mismatched files at startup, drains any existing freelist pages (`PRAGMA incremental_vacuum`) and checkpoints/truncates startup or migration `-wal` (`PRAGMA wal_checkpoint(TRUNCATE)`) on every boot (running an immediate pressure `Retention` pass at startup when an active `PLURNK_SERVICE_STORAGE_QUOTA_BYTES` measures `pressure` or `exceeded`, #1698), compacts `derivation_fts` inverted-index tombstones fully (`INSERT INTO derivation_fts(derivation_fts) VALUES('optimize')`) during forced reclamation or quota pressure and incrementally (`INSERT INTO derivation_fts(derivation_fts, rank) VALUES('merge', 64)`) during routine unlimited sweeps when derivations are collected, and steps `PRAGMA incremental_vacuum` after retention when free pages reach `PLURNK_SERVICE_RECLAIM_MIN_FREE_BYTES`. Retention sweeps release free SQLite page-cache memory with `PRAGMA shrink_memory`. Shutdown runs retention, WAL truncation, and `PRAGMA optimize` on the writer. |

### §workspace-horizon Workspace operational horizon

A workspace is the complete operational universe of every `model` session and workspace-scoped `_plurnk` execution inside it:

| Boundary | Invariant |
|---|---|
| Cross-workspace isolation | `model` and `_plurnk` invocations never enumerate, read, create, mutate, or delete sibling workspaces (`workspaces` and `largest` in `storage:///`, `plurnk.storage`, and `## Storage Quota` include only the active `workspaceId` with zero foreign `kind: "workspace"` entries, and `plurnk.storage` exposes no cross-workspace deletion action). Workspace lifecycle (`workspace.{create,list,archive,delete}` and `service.storage.*`) belongs exclusively to `client` and operator surfaces. |
| Host & service visibility | Host- and service-level read-only facts needed inside the workspace remain visible: aggregate daemon storage posture (`state`, `scope`, `quotaBytes`, `pressureThreshold`, `headroomBytes`, `usedBytes`, `percent`, `breakdown`, `measuredAt`), the active workspace's own `projectRoot` and `workspace` detail, inherited `host`/`service` Functionality (`mcp`, `skills`, `personas`, `env` ceilings), and model catalogs. |

### §storage-quota Storage quota accounting, write admission, and physical reclamation

```mermaid
stateDiagram-v2
    [*] --> unlimited : quotaBytes == null
    [*] --> normal : used < pressure
    normal --> pressure : used >= pressure (auto-reclaim + ## Storage Quota)
    pressure --> exceeded : used >= quota (emergency reclaim + 507 write gate)
    exceeded --> pressure : delete / remove / reclaim
    pressure --> normal : used < pressure
```

Storage quota governs unified physical OS footprint across daemon persistence (SQLite main/WAL/SHM plus `stateDir`/`cacheDir` and explicit private `execScratch`) and scope-governed workspace files (with symlink-safe inode deduplication), projected to clients and models as four domain buckets (`filesBytes`, `extendedBytes` for `workspace:///` and `session://` Extended Storage entries, `sessionsBytes` for model session history, and `otherBytes` for residual internal storage) summing exactly to `usedBytes` (and per-workspace `totalBytes`), paired with per-workspace top paths, top Extended Storage entries (`topEntries`, `kind: "entry"`), and per-session subtrees (`exclusiveBytes` counting space released upon deleting that session subtree plus GC):

| Knob / surface | Contract |
|---|---|
| `PLURNK_SERVICE_STORAGE_QUOTA_BYTES` | Host-only daemon ceiling in bytes (`-1` unlimited; positive integer activates enforcement). |
| `PLURNK_SERVICE_STORAGE_QUOTA_SCOPE` | Host-only filesystem inclusion rule: `auto` (default: counts workspace files under confined `PLURNK_SERVICE_PROJECT_ROOT_BASE` including stray files beneath that base; excludes unconfined host directories), `state` (daemon persistence only), or `all` (includes every rooted workspace). |
| `PLURNK_SERVICE_STORAGE_PRESSURE`, `PLURNK_SERVICE_STORAGE_LARGEST_ITEMS` | Pressure readout threshold (`0%..100%`, default `80%`) and top-consumer item cap (default `5`); client-configurable at service scope. |
| `PLURNK_SERVICE_STORAGE_HEADROOM_BYTES` | Host-only reserved SQLite headroom above `quotaBytes` (default `8388608` / 8 MiB) keeping conversational turns, reads, and cleanup operations alive past `100%` without hitting `SQLITE_FULL`. |
| `PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES` | Optional per-workspace byte ceiling (`-1` unlimited; positive integer), workspace-configurable as a monotonic ceiling (`min()`-tightened inward). |
| `PLURNK_SERVICE_SQLITE_JOURNAL_SIZE_LIMIT` | Host-only SQLite `PRAGMA journal_size_limit` in bytes (`-1` auto-derives `min(16 MiB, max(64 KiB, 10% of quota))` when quota is active; non-negative sets explicit limit). When `PLURNK_SERVICE_STORAGE_QUOTA_BYTES > 0` and `PLURNK_SERVICE_SQLITE_MAX_PAGE_COUNT` is unset, startup derives `PRAGMA max_page_count` from `ceil((max(quota, currentDbBytes) + headroom) / pageSize)`. |
| Write admission (`507 quota-exceeded`) | Growing `edit` (non-emptying), `copy`, cross-scheme `move`, `work`, `fork`, non-exempt `exec`, `appendPassiveStream`, `createWorkspace`, `createSession`, `forkSession`, message attachments, and mutating `_plurnk` scheduled macros evaluate physical bytes against daemon/workspace quotas and run a staged emergency `Retention` purge ladder when over quota: (1) retire expired forensic tails + evict cold reproducible `derivations` + compact `derivation_fts` (`optimize`) + `incremental_vacuum` + `wal_checkpoint(TRUNCATE)`; (2) if still over physical quota, purge the hidden recycle bin (`active = 0` completed-turn `log_entry_rows` and unreferenced `ops`/`reasoning` `turn_source_rows`) oldest-first by kill sequence (`log_curation_effects`) until physical bytes fit or the bin empties (#1713); (3) only if still over quota, run aggressive sealed stream head-segment eviction (scoped strictly to the breached workspace when only `PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES` is exceeded); (4) refuse with `507 https://problems.plurnk.xyz/storage/quota-exceeded` only when live bytes still exceed the ceiling. Read-only status probes (`GET /storage`, `service.storage.status`, `storage:///`, `plurnk.storage` `status`) never mutate SQLite or trim stream segments, and turn-boundary pressure collection reclaims only dead/expired bytes, cold reproducible derivations, and (if physical bytes exceed the hard ceiling) hidden recycle-bin rows without evicting stream segments. Plain conversational turns, `read`, `find`, `kill`, `note`, `wait`, `done`, `fail`, `send`, emptying `edit`, shrinking `workspace.files.{write,upload}`, same-scheme `move`, `closePassiveStream`, `plurnk.question`, `plurnk.storage`, and read/pure `plurnk` family calls remain admitted inside reserved headroom. |
| Packet gauge (`## Storage Quota`) | Pure `StorageReadout` section emitted directly after `## Log Curation` only when daemon or current workspace live state (excluding exclusive hidden recycle-bin bytes, #1713) is `pressure` or `exceeded` (omitted when `unlimited` or `normal`), reporting compact JSON (`state`, `usedBytes`, `quotaBytes`, `percent`, `breakdown: { files, extended, sessions, other }`, scoped `workspace`, and `largest` confined strictly to active-workspace `file`/`dir`/`entry` — including Extended Storage and settled `exec:///` output channels (`exec:///<runtime>/<id>#<channel>`) — and quiescent descendant `session` items spawned by the calling session per {§workspace-horizon}). Omits internal reclamation metrics (`reclaimableBytes` and `binBytes` stay operator-only). |
| `storage:///` & `plurnk.storage` | Read-only zero-DB-write `storage:///` scheme (`storage:///`, `storage:///workspace`, `storage:///sessions`) inspects live accounting even at `100%` quota, keeping aggregate daemon scalars while filtering `workspaces` and `largest` to the active workspace (and, for model callers, excluding hidden recycle-bin bytes from reported live usage/state and confining `largest` session candidates to quiescent descendants spawned by the calling session; {§workspace-horizon}). Operator surfaces (`GET /storage`, `service.storage.status`) report physical `usedBytes` plus exclusive `binBytes` (excluding contents shared with live rows or forks). Native `plurnk.storage` runtime tool exposes `status` (`read`) and proposal-gated `host` cleanup (`remove_path` strictly jailed inside `realpath(project_root)` and refusing `.git` and `!glob`-excluded paths, and `delete_session`, which for model sessions is restricted to quiescent children and forks in the caller's `parent_session_id` descendant lineage, refusing self with `409` and siblings/ancestors with `403`); Extended Storage entries (`workspace:///`, `session://`) are trimmed or removed via `edit`/`kill` and terminated execution outputs via scoped `kill` (`#channel`, `range`, or `pattern`, {§stream-control}), while non-destructive space reclamation runs automatically in the daemon and remains available to operators via `service.storage.reclaim`. |
| Immediate reclamation (`kill`, emptying `edit`, shrinking file saves, `session.delete`, `workspace.delete`, `reclaimStorage`) | `session.delete`, `workspace.delete`, `kill`, emptying `edit`, and shrinking `workspace.files.{write,upload}` (when daemon or workspace quota is pressured/exceeded) run immediate unreferenced content GC + `incremental_vacuum` + `wal_checkpoint(TRUNCATE)`, return `reclaimedBytes` (on explicit deletion/reclaim actions), and broadcast `storage/changed` on daemon or workspace state transitions (and `workspace/deleted` for workspaces). When daemon or workspace storage state is `exceeded`, rooted file `kill` omits `log_entries.patch` ({§log-wire-format}) so deletion frees space rather than retaining a pre-image diff in SQLite. `workspace.delete` validates `deleteFiles: true` upfront (`403` on `/`, `$HOME`, or unconfined paths under confined `ProjectRootPolicy` before DB mutation), evicts warm capability residency (`409 live-work` if leased), deletes DB rows and workspace `stateDir`, and defaults `deleteFiles` to `true` for confined workspace subdirectories and `false` for unconfined host folders. |

### §host-resource-cache Shared read-only host cache (`host.db`)

Universal read-only host projections (`skill://plurnk/**`, including all installed `@plurnk/*` `SPEC.md` and `.d.ts` declarations plus `configuration/.env.defaults`) are served from a rebuildable, read-only SQLite cache (`$XDG_CACHE_HOME/plurnk/host.db`, independent of `PLURNK_SERVICE_STATE_ROOT`, overridable via `PLURNK_SERVICE_HOST_CACHE_DB`) rather than materialized into per-tenant `plurnk.db` (#1712):

| Concern | Rule |
| --- | --- |
| Build & invalidation | Keyed by a deterministic fingerprint of installed `PlurnkSkill` sources + mimetype projection identities (`schema_version = 1`). Built lazily on first use (or prebuilt offline for read-only multi-tenant mounts via `plurnk-service host-cache [--json]`, honoring `PLURNK_SERVICE_HOST_CACHE_DB` without opening `plurnk.db`, contacting the network, or requiring `PLURNK_SERVICE_UPDATEABLE=1`) into a sibling temporary file (`host-cache-sql/write/schema.sql`), optimized (`derivation_fts` `'optimize'`, `PRAGMA journal_mode = DELETE`, `VACUUM`), and atomically renamed into place; concurrent builders coalesce via an exclusive lock file with PID liveness checks. If `host.db` is missing or stale on a read-only mount (`EROFS`/`EACCES`/`EPERM`), build fails with an actionable diagnostic naming `plurnk-service host-cache` and `PLURNK_SERVICE_HOST_CACHE_DB` rather than falling back to tenant `plurnk.db`. |
| Single-schema routing & upgrade eviction | Tenants open `host.db` strictly read-only (`host-cache-sql/read/queries.sql`) and route `skill://plurnk/**` `READ`, `COPY`, path-only `FIND` (with exact precomputed folder token weights), and pattern `FIND` (`~fts`, `&graph`, literal, glob, regex, xpath, jsonpath) through `ResourceTreeScheme` without `ATTACH`ing across core SQL schemas and without writing rows to tenant `entries`, `contents`, or `derivations`. Startup `Retention.prepareStorage()` evicts legacy tenant `skill://plurnk` rows across all workspaces, collects orphaned derivations/contents, optimizes `derivation_fts`, and reclaims pages before quota limits and initial storage status are evaluated so upgraded databases reclaim those bytes on first boot without requiring per-workspace `FIND`. |
| Quota exclusion | `StorageAccounting` excludes `host.db` and `models.db` (plus `-wal`/`-shm` sidecars) from tenant `PLURNK_SERVICE_STORAGE_QUOTA_BYTES` accounting so shared host caches cost `0` bytes per tenant across multi-tenant deployments. |

### §workspace-files Workspace project files (`file:///`) and collaborative sync

`WorkspaceFiles` exposes direct `client`-principal operations over a workspace's `project_root` member files (`file:///` only; `workspace:///` and `session://<name>/*` remain the model's internal Extended Storage) without requiring an active session, honoring {§membership}, {§fs-namespace}, {§file-snapshot-revision}, `ProjectRootPolicy`, `FileCreationPolicy`, and {§storage-quota}:

| Surface / knob | Contract |
|---|---|
| `PLURNK_SERVICE_FILE_UPLOAD_MAX_BYTES` | Host-only ceiling (`-1` unlimited or positive integer, default `26214400` / 25 MiB) enforced while streaming `PUT /acp/:workspaceId/files` (`413 file-upload-limit`). |
| `PLURNK_SERVICE_FILE_EDIT_MAX_BYTES` | Host-only ceiling (`-1` unlimited or positive integer, default `2097152` / 2 MiB, clamped against `PLURNK_SERVICE_FILE_MATERIALIZE_MAX_BYTES` when positive) governing inline UTF-8 collaborative `read`/`write` and live collaborative file rooms (`413 file-edit-limit`). |
| `PLURNK_SERVICE_FILE_ROOM_FLUSH_MS`, `PLURNK_SERVICE_FILE_ROOM_IDLE_MS` | Host-only live room flush debounce (`>= 0` ms, default `1500`) and clean inactivity eviction window (`-1` disabled or positive integer ms, default `300000` / 5 min, closing idle sockets with `4000 room-idle`). |
| `WS /acp/:workspaceId/files/live?path=<rel>` (`openWorkspaceFileLiveSession`) | Ephemeral RAM-only `Y.Doc` collaborative editing room over writable UTF-8 member files (`Y.Text("content")` framed on logical lines via `splitTrailingEol`/`joinTrailingEol` preserving `\n`, `\r\n`, or explicit `noeol` `""` so room line numbers match `TextCoordinates.logicalLines` without a phantom trailing blank line; non-text Yjs structs/types fail `415 binary-write-unsupported` and updates past `PLURNK_SERVICE_FILE_EDIT_MAX_BYTES` fail `413 file-edit-limit` without mutating the room; zero CRDT state is persisted in SQLite). Clears daemon local Awareness state (`setLocalState(null)`), enforces `files:write:<workspaceId>` on upgrade (`404` when workspace ungranted, `403 insufficient_scope` on `files:read`), overwrites Awareness `user.name` with verified `actor` (`claims.handle ?? claims.name`) when present and isolates client IDs per peer, flushes atomically through `WorkspaceFiles.write` (`StorageAccounting` `507` refusals emit `{ type: "flush-error", problem }` while retaining in-memory edits) on debounce, `{ type: "flush" }`, last-peer disconnect, and `close()`, projects settled model/client/external disk changes into open rooms as minimal character/line `Y.Text` deltas, evicts open rooms (`4004 file-removed`) when `members` rules exclude or disable a file, flushes dirty workspace rooms at a mandatory pre-operation barrier before any `Dispatcher` statement or `WorkspaceFiles` read/write/download/upload on that workspace, and reports `files:flushing` in `service.quiescence` only while a room has an armed or in-flight flush (idle connected rooms sit in `#passiveSockets` without blocking hibernation). |
| `workspace.files.list` | Paginated projection (`WorkspaceFilesListResult`: `{ projectRootKind: "project" \| "headless", total, offset, nextOffset?, items, directories? }`, each `WorkspaceFileSummary` carrying `rule` naming the governing `members` rule in `workspace.members.list`, and `directories` on `offset === 0` listing sorted non-ignored, non-excluded empty in-root subdirectories pruned breadth-first via `git check-ignore`) of live regular member files inside confinement filtered by optional `prefix` and `query` before slicing `[offset, offset + limit]`; headless workspaces (`project_root = null`) return `projectRootKind: "headless"` with empty `items`. |
| `workspace.files.read` / `workspace.files.write` | UTF-8 collaborative read (`415 binary-read-unsupported` on binary, `413` over edit limit, `404` on non-member) and atomic `FileSnapshot.serialize` + `FilePublication.write` save/create (or confined in-root directory creation without `.gitkeep` when `directory: true`, returning `mimetype: "inode/directory"` and `sizeBytes: 0`) enforcing `507` quota admission, `expectedRevision` / `createOnly` optimistic concurrency (`412 file-revision-conflict` returning `currentRevision`), `409 path-occupied-by-file`, `403 path-occupied-by-nonmember`, and `FileCreationPolicy` + auto-membership on file create. |
| `workspace.files.move` / `workspace.files.delete` | Safe member rename/move (`409 destination-exists`, `403` on non-member/read-only/outside-confinement) and `507`-exempt disk deletion returning `reclaimedBytes` with immediate orphan collection. Disk-preserving membership curation is owned exclusively by `workspace.members.*` ({§tools-resource-materialization}). |
| `GET/HEAD/PUT /acp/:workspaceId/files` | Streaming workspace-scoped binary/text download and upload on `/acp` ({§acp-http-authorization}) carrying `ETag`, `X-Plurnk-Revision`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `If-Match`/`If-None-Match` `412` checks, and forced `Content-Disposition: attachment` + `Content-Security-Policy: sandbox` on `download=1` or active HTML/SVG/XML/JS MIME types. |
| `workspace/file-changed` | Discrete Watch notification (`{ workspaceId, paths, source: "model" \| "client" \| "external", event: "create" \| "write" \| "move" \| "delete", actor? }`) emitted on settled model `File`/`plurnk.storage` mutations, `workspace.files.*` / HTTP `PUT` (carrying ephemeral sanitized `actor` from verified `claims.handle ?? claims.name` when present, never `sub`), and external disk divergences detected by `GitMembership.indexGitMembership`. |
| Capability enforcement & non-enumerability | When bearer capabilities narrow a principal to `files:*` scopes (`!acp`, {§credential-authority}), `Daemon` and `/acp` admit only `initialize`, `workspace.list` (filtered to granted rooted workspaces inside `PLURNK_SERVICE_PROJECT_ROOT_BASE` carrying `capabilities`), `workspace.files.{list,read,write,move,delete}`, `entry.{write,delete}` on `workspace:///*`, HTTP `GET`/`HEAD`/`PUT /acp/:workspaceId/files`, HTTP `GET`/`HEAD`/`PUT`/`DELETE /acp/:workspaceSpecifier/entries` ({§workspace-entries}, {§acp-workspace-entries}), live `WS /acp/:workspaceId/files/live`, and `/notifications` (filtered to granted workspaces). Ungranted workspaces (and headless or out-of-confinement workspaces on `/files`) return non-enumerable `404 workspace-not-found`; mutating operations within a read-only grant return `403 insufficient_scope` (`files:write:<workspaceId>`); quota (`507`) and revision (`412`) checks stay unchanged; sessions, prompts, `/share`, `/storage`, `/quiescence`, `/mcp`, and non-allowlisted actions refuse with `403 insufficient_scope` (`acp`). |

### §workspace-entries Extended Storage entries, CAS revisions, and workspace downloads

| Surface | Contract |
|---|---|
| Channel `revision` | Lowercase 64-hex SHA-256 digest computed over exact wire payload bytes: raw decoded bytes (`Buffer.from(storedBase64, "base64")`) on binary MIME channels (`MimetypeBinary.isBinaryMimetype`) and UTF-8 bytes (`Buffer.from(storedText, "utf8")`) on textual channels. |
| `writeEntry` (`ClientOperations.writeEntry`) | Writes or appends `workspace:///` and `session://` Extended Storage channels (`content?`, `bytes?`, `mimetype?`, `encoding?: "utf8" \| "base64"`, `mode?: "replace" \| "append"`, `expectedRevision?: string \| null`, `createOnly?: boolean`), evaluating optimistic concurrency inside the workspace turn gate (`412 daemon:entry/entry-revision-conflict` carrying `expectedRevision` and `actualRevision` on mismatch or existing target under `createOnly: true` / `expectedRevision: null`), enforcing `507` quota admission (`StorageAccounting.assertWriteAdmitted`, admitting shrinking replacements), journaling a client `edit` row in `_plurnk`, and returning `ClientEntryWriteResult` with post-write `revision`. |
| `deleteEntry` (`ClientOperations.deleteEntry`) | Deletes a `workspace:///` or `session://` entry or named `#channel` (`session://` requires `contextSessionId`), **exempt from `507` storage quota** so over-quota workspaces can reclaim Extended Storage space ({§storage-quota}). Inside the workspace turn gate, returns `404 daemon:entry/entry-not-found` when absent, checks `expectedRevision` against the addressed (or primary) channel's SHA-256 digest (`412 entry-revision-conflict`), deletes the channel (removing the entry row when no channels remain) or the whole entry when `channel` is omitted, invokes `StorageAccounting.noteContentDeletion`, journals a client `kill` row in `_plurnk`, and returns `ClientEntryDeleteResult` (`{ deleted: true, target, channel?, previousRevision }`). |
| `openWorkspaceEntryDownload` (`ClientReads.openWorkspaceEntryDownload`) | Opens `WorkspaceEntryDownload` (`{ target, channel, mimetype, binary, sizeBytes, revision, openStream }`) without requiring `sessionId` for `workspace:///`, `skill://`, `persona://`, `acp://`, `plurnk:///messages/*`, and `message://` (requiring `sessionId` for `session://` and session-relative `log:///`). Bundled skill files (`skill://<alias>/<subpath>`) stream raw disk bytes via `readSkillFileBytes` with path-derived MIME and exact SHA-256 `revision`; message attachment URIs (`plurnk:///messages/<session>/<loopId>/<replyId>/<index>/<+name>`) stream raw attachment bytes directly without UTF-8 loss. |
| `workspace/entry-changed` | Discrete Watch notification (`{ workspaceId, target, channel?, source: "model" \| "client" \| "_plurnk", event: "create" \| "write" \| "move" \| "delete", revision: string \| null, actor? }`) emitted once per committed `workspace:///` entry mutation across `client` (`writeEntry`, `deleteEntry`, `dispatchClientAction`), `model` (`edit`, `copy`, `move`, `kill`), and `_plurnk` turns (`revision` is the post-mutation 64-hex SHA-256 digest, or `null` on `delete`). |

---

## §core-extension-composition Extension composition

Installed extension discovery follows {§extension-discovery} (`@plurnk/*` packages plus exact third-party npm package names listed in host-only `PLURNK_SERVICE_EXTENSIONS`), with `plurnk.kind === "exec"` host-executor packages gated by {§executor-policy} (`PLURNK_EXECS_ONLY`, `PLURNK_EXECS_<TAG>=0`). Core arbitrates every addressable scheme and runtime name before mutating host registries: reserved core names reject all extension claims, distinct owners reject collisions in either order, rescanning the same kind/package is a no-op, and core (`FunctionalityManager`) and module protocol runtimes compose their output scheme and optional resource facet under one claim governed by their owning module/family confinement rather than `PLURNK_EXECS_*`.

---

## §bundled-set Bundled Set

`@plurnk/plurnk-service` is the sole manifest owner of the default extension and module set: required VM organs, protocol modules (`@plurnk/plurnk-{acp,auth,mcp,schedule,skills}`), extension frameworks, and the four VM-channel mimetypes (`@plurnk/plurnk-mimetypes-{application-json,text-diff,text-markdown,text-plain}`) live in `dependencies`, while concrete bundled leaves and optional modules (`@plurnk/plurnk-web` web client module at `/`, `@plurnk/plurnk-otel`, `@plurnk/plurnk-schemes-http`, `@plurnk/plurnk-execs-common` {§executor-policy}, default `@plurnk/plurnk-mimetypes-*` format/image/audio/pdf handlers, and non-optional tree-sitter grammars {§mimetype-binary-input}, {§mimetype-grammar-packages}) live in `optionalDependencies` so standard npm installs include the full bundled set by default and `npm install --omit=optional` yields a self-sufficient lean microkernel. Frameworks remain extension-free and opt-in packages (optional `@plurnk/plurnk-mimetypes-grammar-*` packages, `tokenizers`) stay outside both sections. The composed service install owns third-party advisory audits at the moderate floor.

---

## Grammar Dependency

Core consumes the language, schemas, and generated types under {§contract-representations}, admitting provider emissions via {§emission-admission} and executing programs via {§turn-record}.

---

## §operator-config Operator Configuration

Operator configuration cascades through environment layers, workspace settings, model selection, and active-file members:

### §host-path-layout Host filesystem layout

On XDG-compatible hosts, artifact semantics select the default location. An unset or empty base variable uses the XDG default; a relative value is ignored rather than resolved against the working directory. When the daemon projects an ambient environment for subprocess or module launches ({§execution-output-identity}, {§mcp-module}), its resolved `HOME` and XDG base directories replace any ambient values they supersede, and an absent `XDG_RUNTIME_DIR` is omitted.

| Class | Base | Plurnk member |
|---|---|---|
| Configuration | `$XDG_CONFIG_HOME` (default `~/.config`) | `plurnk/conf.d/*.{conf,env}`, `plurnk/.env`, `plurnk/.env.local`, `plurnk/AGENTS.md`, `plurnk/AGENTS.local.md`, `plurnk/mcp.json`, `plurnk/mcp.d/*.json`, `plurnk/skills/<name>/SKILL.md` |
| Durable user data | `$XDG_DATA_HOME` (default `~/.local/share`) | `plurnk/plurnk.db` and SQLite sidecars |
| Persistent operational state | `$XDG_STATE_HOME` (default `~/.local/state`) | On-demand workspace/module directories ({§module-seam-slices}) |
| Reproducible cache | `$XDG_CACHE_HOME` (default `~/.cache`) | `plurnk/models.db` cached SQLite model catalog ({§model-catalog-cache}, {§startup-admission}); created on explicit update |
| Shared global roots | `$XDG_CONFIG_HOME` then user home | `agents/AGENTS.md`, `agents/AGENTS.local.md`, `agents/mcp.json`, `agents/mcp.d/*.json`, `agents/skills/<name>/SKILL.md` (`xdg-global`), then `.agents/AGENTS.md`, `.agents/AGENTS.local.md`, `.agents/mcp.json`, `.agents/mcp.d/*.json`, `.agents/skills/<name>/SKILL.md` (`global`, {§functionality-inspection}) |
| System vendor roots (opt-in `system`) | `$XDG_CONFIG_DIRS` (default `/etc/xdg`, colon-separated absolute dirs) | `plurnk/conf.d/*.{conf,env}`, `plurnk/mcp.json`, `plurnk/mcp.d/*.json`, `plurnk/skills/<name>/SKILL.md`, `agents/mcp.json`, `agents/mcp.d/*.json`, `agents/skills/<name>/SKILL.md` (active only when `PLURNK_SERVICE_ROOTS` includes `system`, {§functionality-inspection}) |

`PLURNK_SERVICE_STATE_ROOT` (absolute; `~/` expands; relative fails hard by name) replaces data, state, cache, and runtime homes with `<root>/{data,state,cache,runtime}`, moving the default database with them (`PLURNK_SERVICE_DB_PATH` still overrides explicitly). Newly created config/data directories use `0700` and newly seeded `.env` files use `0600`.

### §operator-config-precedence Environment cascade, defaults floor, and CLI

Configuration resolves in two monotonic stages: **Stage 1 (Host baseline, read-only)** assembles the host environment low-to-high, and **Stage 2 (In-service cascade)** layers persisted overrides strictly inward (`host → service → workspace → session → turn`):

| Stage / Priority | Source | Ordering & Scope |
|---:|---|---|
| 1.1 | Assembled package `.env.defaults` | Set-if-unset floor; one owner per key across `@plurnk/plurnk-service` and installed `@plurnk/*` packages ({§extension-discovery}). |
| 1.2 | Drop-ins (`conf.d/*.{conf,env}`) and `$XDG_CONFIG_HOME/plurnk/.env` / `.env.local` | Optional vendor drop-ins `$XDG_CONFIG_DIRS/plurnk/conf.d/*.{conf,env}` (right-to-left across `XDG_CONFIG_DIRS` when `PLURNK_SERVICE_ROOTS` includes `system`), then `$XDG_CONFIG_HOME/plurnk/conf.d/*.{conf,env}` (`^[0-9A-Za-z_-]+\.(conf\|env)$` regular files and symlinks to regular files in ASCII lexicographical order), then `.env`, then `.env.local` (#1351, #1685). |
| 1.3 | `--config=<path>` | Singular service-owned explicit file. |
| 1.4 | `--env-file*` | Repeatable explicit files; later selected files win; `--env-file-if-exists` skips absent files. |
| 1.5 | Initial shell environment | Preserved over every file layer. |
| 1.6 | Derived service CLI flags | Assigned last in Stage 1 (`--<kebab-cased-name>` from active `PLURNK_SERVICE_*` and shared keys). |
| 2.1 | Service tier (`service_config` + `ServiceSecretStore`) | Daemon-wide persisted overrides (`service.config.{list,set,unset}` with optional `secret?: boolean` and `plurnk-service config {set [--secret],unset}`). Non-secrets live in SQLite `service_config`; secret-named or `secret: true` entries live exclusively in encrypted `$XDG_STATE_HOME/plurnk/config-secrets.enc` (`0600` AES-256-GCM + HKDF-SHA256 from `.config-key`, envelope v2 `{ version: 2, entries, workspaces? }` reading v1 and v2, never SQLite or `share`) and register on `ExecEnv` so lockfiles, CLI views, and subprocess launches redact and scrub them regardless of key name. |
| 2.2 | Workspace tier (`workspace_config` + `ServiceSecretStore`) | Per-workspace persisted overrides (`workspace.config.{list,set,unset}` with optional `secret?: boolean` and `workspace.create({ config })` accepting `string \| { value, secret? }`) for workspace-aware knobs, provider credentials, model aliases (`PLURNK_MODEL_*`), base URLs (`PLURNK_BASEURL_*`, `OPENAI_BASE_URL`, `OLLAMA_{BASE_URL,HOST}`), and non-host-only `PLURNK_PROVIDERS_*` settings (including `PLURNK_PROVIDERS_PROVIDER_<ID>_API_KEY_ENV`); workspace secrets live exclusively in `ServiceSecretStore`'s `workspaces[workspaceId]` partition (purged only after quiescent `deleteWorkspace` succeeds). |
| 2.3 | Session tier (`sessions` cascade columns) | Per-session persisted overrides (`session.config.{list,set,unset}`) for the 6 session-ring knobs (`PLURNK_MODEL`, `PLURNK_MODEL_CHILD`, `PLURNK_PERSONA`, `PLURNK_PROVIDERS_EFFORT`, `PLURNK_SERVICE_PROPOSALS`, `PLURNK_SESSION_VISIBILITY`, {§session-model-selection}, {§persona-discovery}); non-session and secret keys fail `400 config-scope-unsupported`, and mutations announce `session/policy`. |

- **Hard floor (host-only):** Bind-time keys (`PLURNK_HOST`, `PLURNK_PORT`, `PLURNK_SOCKET`, `PLURNK_SERVICE_DB_PATH`, `PLURNK_SERVICE_STATE_ROOT`, `PLURNK_SERVICE_AUTO_VACUUM`, `PLURNK_SERVICE_EXTENSIONS`, `PLURNK_SERVICE_SQLITE_*`, `PLURNK_AUTH_*`), host confinement knobs (`PLURNK_SERVICE_CLIENT_CONFIG`, `PLURNK_SERVICE_PROJECT_ROOT_BASE`, `PLURNK_PROVIDERS_PUBLIC_ONLY*`, `PLURNK_PROVIDERS_HTTPS_ONLY*`, `PLURNK_PROVIDERS_PROVIDER_*_API_KEY_FILE`, `PLURNK_SERVICE_EXEC_ENV_INHERIT`, `PLURNK_SERVICE_EXEC_ENV_INCLUDE`, `PLURNK_SERVICE_EXEC_ENV_EXCLUDE`, `PLURNK_SERVICE_EXEC_SCRATCH`, `PLURNK_SERVICE_EXEC_CONCURRENCY`, `PLURNK_SERVICE_SHARE_FOLDER`, `PLURNK_SERVICE_UPDATEABLE`, `PLURNK_SERVICE_ROOTS`, `PLURNK_SERVICE_POLICY`, `PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN`, `PLURNK_SERVICE_IDLE_EXIT_SEC`, `PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC`, `PLURNK_SERVICE_IDLE_SCHEDULE_MODE`, `PLURNK_SERVICE_IDLE_SCHEDULE_HORIZON_SEC`, `PLURNK_SCHEDULE_MIN_INTERVAL_SEC`, `PLURNK_SCHEDULE_MAX_PER_WORKSPACE`, `PLURNK_SCHEDULE_MAX_TOTAL`, `PLURNK_ACP_*`, `PLURNK_EXECS_*`, `PLURNK_EXTENSIONS_*`, `PLURNK_OTEL_*`, `OTEL_*`, `PLURNK_SCHEMES_HTTP_*`, `PLURNK_MIMETYPES_BINARY_INPUT_MAX_BYTES`, `PLURNK_WEB_*`), and family-definition keys (`PLURNK_{MCP,SKILLS,PERSONAS,SCHEDULE}_*`, `PLURNK_MEMBERS_*` except `PLURNK_MEMBERS_AUTO_ADD`) never move beneath the host tier (`403 config-host-only` or `403 config-family-managed`), regardless of `PLURNK_SERVICE_CLIENT_CONFIG`.
- **Fail-safe client allowlist (`PLURNK_SERVICE_CLIENT_CONFIG`):** Comma-separated list of exact key names, prefix globs (`PLURNK_MODEL_*`), the `credentials` token (matching provider credential names and non-`PLURNK_SERVICE_*` `secret: true` entries), and `!`-prefixed deny exclusions (`!KEY`, `!PREFIX_*`, `!credentials`, matched ASCII case-insensitively where deny wins unconditionally regardless of selector ordering); empty, `none`, deny-only lists, `!*`, or malformed selectors fail closed (`403 config-not-allowed`, `writable: false`, with malformed tokens flagged by `config check` and reload diagnostics). Advertised on `ApplicationDaemonPolicy.config` (`{ allowlist, writable }`) and reflected per key in `{service,workspace}.config.list` and `models.providers` (`editable`). Local CLI `plurnk-service config {set,unset}` operates with operator authority (bypassing the client allowlist while remaining bound by the hard floor) and live-reloads a running daemon via `SIGHUP`.
- **Loud shadow provenance:** Whenever a `service`-tier entry shadows an explicit Stage 1 host override (not `.env.defaults`), the cascade records a `configuration_service_shadow` notice and `ConfigEntry.shadows` reports `{ origin, source, value }`.
- **3-tier credential–endpoint isolation & client egress confinement:** Across `host (0) < service (1) < workspace (2)`, whenever a route's endpoint override (`PLURNK_BASEURL_<alias>`, `PLURNK_PROVIDERS_PROVIDER_<ID>_BASE_URL`, `<ID>_BASE_URL`, `OPENAI_{BASE_URL,API_BASE}`, or `OLLAMA_{BASE_URL,HOST}`) or credential indirection (`PLURNK_PROVIDERS_PROVIDER_<ID>_API_KEY_ENV`) originates at tier $T > 0$, all credentials from outer tiers $< T$ are stripped (`403 credential-scope-mismatch` when required credentials are absent at tier $\ge T$, and never transmitted to optional-auth endpoints). Host-only `PLURNK_PROVIDERS_PUBLIC_ONLY=1` and `PLURNK_PROVIDERS_HTTPS_ONLY=1` ({§provider-configuration}) refuse non-public or plain-HTTP client-configured (`service` / `workspace`, endpoint tier $> 0$) provider URLs at config-write time and provider dial time (`403 provider-url-forbidden`), while leaving pure `host`/catalog endpoints (`endpointTier === 0`) exempt.

A working directory's `.env` never configures plurnk (#926). The running daemon retains an immutable snapshot of its initial shell environment and CLI flags and hot-reloads `$XDG_CONFIG_HOME/plurnk/.env`, `.env.local`, `--config`, and `--env-file*` whenever their `stat` signature changes before turn admission, model catalog/selection operations, workspace/session creation, module actions, `/health` probes, or `SIGHUP` (`plurnk-service reload`), removing deleted file-owned keys (or restoring `.env.defaults`) while preserving shell and CLI precedence (#1446). Live syntax or knob errors are contained in `ConfigurationDiagnostics` ({§configuration-repair-path}) without crashing the daemon; bind-time keys keep their boot-admitted values and emit a `configuration_restart_required` `warn` Notice (`<KEY> changed in <file>; restart the daemon to apply.`). Any `PLURNK_*` key in `$XDG_CONFIG_HOME/plurnk/.env`, `.env.local`, or `--config` not declared by an assembled panel (or client/bench namespaces) emits one `info` Notice from `engine:configuration` (`configuration_undeclared`) without blocking boot. `scripts/env-surface-policy.mjs` enforces that the cascading environment is the only home for a choice (`undeclared`, `fallback`, `reader-fallback`, `default-constant`, `tunable`, `timer-literal`, `dead-knob`, `duplicate-owner`, `test-floor`), and the flag-parity check binds `PLURNK_SERVICE_*` reads and `.env.defaults` declarations both ways.

`plurnk-service config` inspects and edits the cascade (`config [--json]`, `config show [--json]`, `config edit`, `config defaults`, `config check`, `config set <KEY> [<VALUE>]` reading `<VALUE>` from stdin when omitted, `config unset <KEY>`). Bare `config` reports running daemon status from the database lock (PID, start and reload timestamps, ACP and `/health` URLs, auth posture, live model route, boot/live overrides, and any bind-time `restartRequired` notices), installed Linux user/system systemd unit or macOS `launchd` user agent state and daemon ownership, active source layers, non-default overrides with secret redaction (`<redacted>` across secret-named keys, non-symbolic embedded credentials inside `PLURNK_MCP_<alias>` definitions including `headers`, `authorization`, secret `env` values, URL userinfo, or malformed JSON, and URL userinfo overrides), and installed template paths (`INSTALL.md`, the user-scope `plurnk.service`, `plurnk.socket`, and `plurnk.plist` templates, `plurnk.nginx.conf`); `config show` prints every resolved configuration key, its redacted effective value, and its winning source layer (`--json` emits machine-readable JSON). Offline `config check` validates core, MCP, schedule, and composed module configuration with the same owning readers as runtime, verifies required provider credentials for configured model routes (`PLURNK_MODEL`, `PLURNK_MODEL_CHILD`), and detects credential value drift between the invoking shell environment and operator configuration files, failing nonzero on invalid configuration, missing route credentials, or credential drift without creating a database, starting a listener, or contacting endpoints. First-run seeding publishes the private config directory atomically without reseeding existing directories. The package ships example `plurnk.service`, `plurnk.socket`, `plurnk.plist`, and `plurnk.nginx.conf` templates plus generated `dist/man/plurnk-service.1` and `dist/completions/{bash,zsh,fish}`.

Shared keys (`PLURNK_HOST`, `PLURNK_PORT`, `PLURNK_SOCKET`, and optional `PLURNK_ACP_URL`) are owned by `@plurnk/plurnk-contracts`. Shipped `.env.defaults` is tested directly (modelless, single policy section). `plurnk-core/.env.test` is the committed real-model gate profile (complete catalog orientation, git admitted when allowed, ambient operator notes/skills/personas/MCP/schedules isolated, server approval set to accept, `PLURNK_SERVICE_POLICY` cleared). Zero-pin (`PLURNK_ZERO_PIN=1`) strips `PLURNK_PROVIDERS_CONTEXT_WINDOW` and alias output/reasoning budgets after env files and before the defaults floor so capacity derives naturally.

### §installation Installation, user supervision, and credential delivery

| Invariant | Contract |
|---|---|
| Supported unit scope & socket activation | On Linux and WSL2, the shipped `plurnk.service` and `plurnk.socket` templates target systemd **user** scope (`$XDG_CONFIG_HOME/systemd/user/plurnk.{service,socket}`, `systemctl --user`, `loginctl enable-linger`) so the daemon runs as the operator user with its XDG paths (`%h/.config/plurnk`, `%h/.local/share/plurnk`) and can optionally scale to `0 MB` RSS via `LISTEN_FDS=1` socket activation and `PLURNK_SERVICE_IDLE_EXIT_SEC` ({§service-quiescence}). On macOS, the shipped `plurnk.plist` template targets `launchd` **user** `LaunchAgent` scope (`~/Library/LaunchAgents/plurnk.plist`, `launchctl bootstrap "gui/$(id -u)"`, `KeepAlive.SuccessfulExit = false`). |
| Credential delivery | Provider credentials live in the login shell, `service.config.set` (`$XDG_STATE_HOME/plurnk/config-secrets.enc`), `$XDG_CONFIG_HOME/environment.d/*.conf` (`0600`) for systemd user services, or `$XDG_CONFIG_HOME/plurnk/.env` (`0600`, never committed to a repository); first-run seeding (`OperatorConfig.ensure`) never copies ambient shell credentials into `$XDG_CONFIG_HOME/plurnk/.env`. |
| Operator-file hot-reload and `ExecReload=` | `plurnk.service` and `plurnk.plist` load `~/.config/plurnk/.env*` directly in-process so `plurnk-service` hot-reloads operator files (`ExecReload=/usr/bin/env plurnk-service reload` or `SIGHUP`); bind-time key edits, unapplied operator-file edits newer than `reloadedAt ?? startedAt`, or boot-override drift surface `restart required` in `plurnk-service config`, `config check`, and `reload`. |
| Truthful supervision reporting | `plurnk-service config` distinguishes packaged user-scope template paths from installed units at `$XDG_CONFIG_HOME/systemd/user/plurnk.service` (`user` scope) and `/etc/systemd/system/plurnk.service` (`system` scope) on Linux and `~/Library/LaunchAgents/plurnk.plist` on macOS, matching the supervisor's reported PID against the running daemon lock PID to report whether the installed unit/agent owns the daemon. |

### §operator-config-workspace-settings Service ceilings, loop limits, and workspace settings

Each service knob in `plurnk-core/.env.defaults` is enforced at its owning read site:

- **Ceilings** (most-restrictive-wins — operator caps it, no client or call widens it): `PLURNK_SERVICE_PROJECT_ROOT_BASE` (empty = unrestricted; `none` = headless workspaces only, refusing rooted `createWorkspace`/`attachWorkspace`, filesystem `members`, local workspace `skills`/`personas` sources, and ACP `additionalDirectories` with `403` and clamping file creation scope to `none`; absolute path with leading `~/` expansion = confines every workspace's `project_root` via physical realpath resolution at or beneath that directory without leaking the base path on `403 project-root-confined`, jails file membership, `members.add`/`discover`, ambient auto-add, file creation, local workspace `skills`/`personas` sources (and disables local archive extraction in `skills`), Git repository discovery, and disk miss probes strictly inside each workspace's own `project_root` for both client and model callers, and clamps `PLURNK_SERVICE_FILE_CREATE_SCOPE` to at most `root`; exposed on `ApplicationPort.daemonPolicy()` alongside registered `families` and family policies, intersected with the principal's verified capability ceiling so restricted principals see `capabilities: { acp: false, session, actor, files, schedule }` and scoped management `families`/`familyScopes` — workspace-admin `acp:<ws>` principals retaining non-`"service"` `families`/`familyScopes` plus `config`, `mcp`, `skills`, and `schedule` confinement descriptors, `schedule:*` principals retaining `schedule: ["workspace"]`, and `session`/`actor`/`files`-only principals receiving empty `families`/`familyScopes` — without widening process confinement while full-authority callers receive the unchanged policy), `PLURNK_SERVICE_GIT_ALLOWED` (`1` admits Git membership/status, else denied), `PLURNK_MEMBERS_AUTO_ADD` (`1` admits file auto-admission under {§membership-auto-add}, `0` denies), `PLURNK_SERVICE_FILE_CREATE_SCOPE` (`none < root < namespace`), `PLURNK_SERVICE_MAX_COMMANDS` (per-emission action ceiling; `-1` uncapped; WAIT is exempt so `0` admits lifecycle-only turns), `PLURNK_SERVICE_READ_MAX_TOKENS` (`-1` uncapped; positive integer caps per-`READ` model curation weight, {§tokenomics}), `PLURNK_SERVICE_HOST_EFFECT_BURST_MAX` (`-1` disabled; positive integer caps rolling auto-approved model `host`-effect bursts per workspace, {§proposal-disposition}), `PLURNK_SERVICE_MAX_STRIKES`, and `PLURNK_SERVICE_MAX_TURNS` (`-1` uncapped; positive clamps `runLoop({ maxTurns })`).
- **Loop and workspace bounds**: `PLURNK_SERVICE_LOOP_TIMEOUT_MS` (cumulative active execution ms per loop; `504 loop_timeout` on exhaustion), `PLURNK_SERVICE_WORKSPACE_WARM_MS` and `PLURNK_SERVICE_WORKSPACE_WARM_MAX` ({§module-workspace-residency}), `PLURNK_SERVICE_FILE_MATERIALIZE_MAX_BYTES`, `PLURNK_SERVICE_STREAM_SEGMENT_BYTES`, `PLURNK_SERVICE_RETAIN_STREAM_BYTES`, `PLURNK_SERVICE_RETAIN_STREAM_MS` ({§stream}, {§content-store}), `PLURNK_SERVICE_PROVIDER_RECOVERY*_MS`, `PLURNK_SERVICE_EMISSION_ATTEMPTS`, `PLURNK_SERVICE_BUDGET_*`, `PLURNK_SERVICE_LINE_ANCHOR_CONTEXT_LINES`, `PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES`, `PLURNK_SERVICE_MIN_CYCLES`, `PLURNK_SERVICE_MAX_CYCLE_PERIOD`, `PLURNK_SERVICE_FILES_ITEMS`, `PLURNK_SERVICE_EXEC_CONCURRENCY`, `PLURNK_SERVICE_EXEC_SCRATCH`, `PLURNK_SERVICE_PROPOSAL_TIMEOUT_MS`, `PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC`, `PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC`.
- **Session-tree turn budget**: owned by the current loop of the topmost non-`_plurnk` ancestor-or-self session; every emission turn and BARE call on the owner's loop and its descendants spends one unit; `LoopDriver` rules `429 max-turns` ({§tokenomics}) and refuses over-budget BARE calls before any provider request.

`workspace.create({ name?, projectRoot?, config?, client? })` and `workspace.config.{list,set,unset}` persist canonical per-workspace overrides in `workspace_config` (validated at write time and clamped inward for ceilings), while `workspaces.settings` holds only non-knob workspace metadata (`{ client?, permissions?, hostBurstTrippedUntil? }`):

| Key / Field | Admitted value | Composition (`host → service → workspace`) |
|---|---|---|
| `PLURNK_SERVICE_FILES_ITEMS` | Integer `>= -1` | Overrides `PLURNK_SERVICE_FILES_ITEMS` (`0` none, `-1` markerless, `N` file-map cap) |
| `PLURNK_SERVICE_MAX_COMMANDS` | Integer `>= -1` | `min()`-tightens outer ceiling (`-1` uncapped; bounds actions only; WAIT exempt) |
| `PLURNK_SERVICE_MAX_TURNS` | Integer `>= -1` | `min()`-tightens outer turn ceiling (`-1` uncapped) |
| `PLURNK_SERVICE_READ_MAX_TOKENS` | Integer `-1` or `>= 1` | `min()`-tightens outer per-`READ` model curation-token ceiling (`-1` uncapped; {§tokenomics}) |
| `PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES` | Integer `-1` or `>= 1` | `min()`-tightens outer per-workspace byte quota ceiling (`-1` uncapped; {§storage-quota}) |
| `PLURNK_SERVICE_HOST_EFFECT_BURST_MAX` | Integer `-1` or `>= 1` | `min()`-tightens outer rolling auto-approved `host`-effect burst ceiling (`-1` disabled; {§proposal-disposition}) |
| `PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC` | Integer `>= 1` | Optional per-workspace rolling burst window in seconds (`60` default; {§proposal-disposition}) |
| `PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC` | Integer `>= 1` | Optional per-workspace tripped lockout reset TTL in seconds (`86400` default; {§proposal-disposition}) |
| `PLURNK_SERVICE_NOTE_REASONING_TOKENS` | Integer `>= 0` | Optional per-workspace reasoning-token threshold for `continued_without_note` (`1024` default, `0` disables; {§operation-results}) |
| `PLURNK_SERVICE_GIT_ALLOWED` | `"0" \| "1"` | `"0"` denies git for the workspace; never overrides outer lockout |
| `PLURNK_SERVICE_FILE_CREATE_SCOPE` | `none \| root \| namespace` | Narrows outer ceiling in `none < root < namespace` |
| `PLURNK_SERVICE_PROPOSALS` | `review \| accept \| reject` | Optional per-workspace override of `PLURNK_SERVICE_PROPOSALS` ({§proposal-disposition}, {§methods}) |
| `PLURNK_MODEL`, `PLURNK_MODEL_CHILD`, `PLURNK_PROVIDERS_EFFORT` | Non-empty string / `EFFORTS` | Optional per-workspace default model, child model, and effort |
| `PLURNK_PERSONA` | Empty string or `SKILL_NAME` | Optional per-workspace default persona seeded onto new root sessions ({§persona-discovery}) |
| `PLURNK_SESSION_VISIBILITY` | `workspace \| actor` | Optional per-workspace default session visibility (`workspace` default; {§application-session-observation}, {§notifications}) |
| `PLURNK_ACTORS_POLICY` | Empty string, `open`, or `closed` | Optional per-workspace actor roster admission policy (`closed` when empty and `PLURNK_ACTORS` is non-empty, else `open`; {§acp-actor-directory}) |
| `client` (`workspaces.settings.client`) | Nonempty string | Stable client self-identification ({§emission-admission}) |
| `workspaces.settings.permissions` | Standing rule map | Standing `allow_always` / `reject_always` proposal decisions recorded on `scope: "always"` resolutions ({§proposal-disposition}, {§acp-proposal-resolve}) |
| `workspaces.settings.hostBurstTrippedUntil` | ISO-8601 timestamp | Temporary host-effect burst lockout expiry cleared on human proposal resolution or expiry ({§proposal-disposition}) |

---

## §rpc Module seam

Core implements `ApplicationPort` ({§application-session-observation}) as its package dependency-direction seam and hosts `@plurnk/plurnk-modules` ({§module-contract}) on its single listener ({§http-host}). `@plurnk/plurnk-acp` exposes the daemon's ACP v2 client surface ({§acp-daemon-client}).

### §module-lifecycle Module lifecycle, composition, and setup seam

```mermaid
flowchart LR
    bind["Bind listener unadmitted"] --> register["Compose first-party + explicit modules"]
    register --> setup["module.setup(ModuleSetupSeam)"]
    setup --> ready["Process-wide schemes ready"]
    ready --> recovery["Reconcile durable lifecycle"]
    recovery --> start["module.start(ApplicationPort)"]
    start --> admit["Listener admitted"]
```

Every registered module's `setup` runs in registration order before any module's `start` ({§module-contract}). Persisted workspaces with no durable work stay passive until first demand. Modules and `start` return values may implement idempotent `stop()` (reject new ingress, settle producers while keeping observer subscriptions alive) and `close()` (unsubscribe observers and release resources).

First-party daemon modules (`@plurnk/plurnk-{acp,auth,mcp,otel,personas,schedule,skills,web}`) are composed by `ServiceModules` alongside any installed `@plurnk/*` packages declaring `plurnk.kind === "module"` ({§extension-discovery}, optional `plurnk.export` defaulting to `"./module"`) and explicit `registerModule` entries (with optional modules `@plurnk/plurnk-{otel,web}` and `kind === "module"` packages skipped cleanly when omitted via `--omit=optional`, installed below their minimum compatible major, or declaring an incompatible `peerDependencies["@plurnk/plurnk-modules"]` range); an explicit registration under the same package owner replaces that composed module, modules declaring HTTP mounts are omitted when no listener is bound, and declared `module.surfaces` (`HttpModuleSurface[]`, exposed via `ApplicationPort.listHttpSurfaces()`) are validated at claim time against each module's own `mounts` and unique `id` ({§module-contract}). Module configuration errors (`ConfigurationError` or `contained`) are diagnosed under `module:<package>` without breaking healthy siblings.

Core's setup seam also exposes host capabilities for the Functionality coordinator and witnesses: `credentials` ({§credential-authority}), `httpAddress()`, `registerProviderMetadataContributor(...)` ({§module-seam-slices}, {§provider-request-authority}), `registerRuntimes(...)`, `registerWorkspaceCapabilityProvider(namespaceOwner, provider)`, `readWorkspaceModuleState(workspaceId, namespaceOwner)` (and `session_module_state`), keyed `workspace_module_entries` CRUD (`readWorkspaceModuleEntry`, `listWorkspaceModuleEntries` with index-backed `prefix`/`afterKey`/`limit`, `writeWorkspaceModuleEntry` with `507` quota admission, `deleteWorkspaceModuleEntry`, and `clearWorkspaceModuleEntries`, counted in workspace `db_bytes` and cascading on workspace deletion), and atomic `replaceWorkspaceCapabilities({ workspaceId, namespaceOwner, state, runtimes })`. Each `workspaceStateDirectory` ({§module-seam-slices}) is lazily allocated with a stable random key in `workspace_module_state` (`0700`) and preserved across cooling and shutdown.

### §module-shutdown-order Module shutdown and deadline

`Daemon.stop()` runs four phases under one shared deadline (`PLURNK_SERVICE_STOP_TIMEOUT_MS`):

1. Reject new capability demand, cancel preparation ({§functionality-adapter}), park loops held on undecided `review` proposals ({§proposal}) or `question` waits ({§question-tool}), and abort remaining proposals, branches, derivations, and session scopes.
2. Begin module `stop()` calls in reverse registration order concurrently.
3. Settle drains, workspace activation/cooling transitions, capability publications, module producers, streaming producers, derivations, mimetypes, schemes, and session cancellation/wake tasks while observers remain subscribed.
4. Join module `close()` calls in reverse order, then maintain and close the database and listener.

Phase failures join one shutdown aggregate without skipping later phases. Past `PLURNK_SERVICE_STOP_TIMEOUT_MS`, unfinished waits abandon with a named error rather than hanging teardown, and the CLI exits (`0` clean, `1` reported error).

### §module-workspace-residency Workspace sharing, quiescence, and residency

The workspace owns its shared environment (enabled skills, MCP servers, outbound agents, membership definitions, runtime publication, tool outputs, and scratch); sessions own only their logs and session-scoped context. Sessions share workspace Functionality by reference with one effective definition per `(workspace, family, alias)`.

A resident capability snapshot (`workspaceGate: "exclusive"`, default on `mcp`, `skills`, `personas`, and `members`) changes only between workspace operations under one exclusive workspace gate, whereas snapshot-independent families (`workspaceGate: "none"` on `env` and `schedule`, mechanically forbidden from publishing `runtimes` or `documents`, {§functionality-adapter}) serialize mutations and refreshes on their per-workspace `(workspaceId, family)` lane without `#workspaceGate` contention or turn-boundary lease handoff:

- Explicit client mutations on `"exclusive"` families acquire with `try` (failing `409 workspace-busy` while the workspace is held); `"none"` families publish concurrently on their family lane (admitting re-entrant MCP tool calls and concurrent participant actions while turns run).
- Accepted model operation mutations on `"exclusive"` families acquire with `wait` (yielding the turn's shared lease during publication and reacquiring before the next operation); `"none"` families settle in place on their family lane without waiting on sibling turns.
- Activation and turn-admission refresh run inside their already-held demand boundary; `service`-scope and catalog refreshes on `"none"` families use `gate: "none"` so busy warm workspaces refresh without `409` skips.
- Providers reject replacement while active requests, input exchanges, or Tasks depend on the old snapshot.

Model execution, capability-aware operations, residency-requiring module actions, and retained provider work lease workspace Functionality; inspection, listing, attachment, and parked state do not. After the last lease releases, `PLURNK_SERVICE_WORKSPACE_WARM_MS` and `PLURNK_SERVICE_WORKSPACE_WARM_MAX` bound idle residency (`0` immediate cooling, `-1` unbounded). Cooling withdraws live capabilities and process runtimes (MCP servers) at the workspace boundary, evicts workspace-scoped transient caches (`LoopDocs` reconciliation state and `MembershipMaterialization` settled-stat entries), and runs `PRAGMA shrink_memory` while preserving durable state in `workspace_module_state`. Activation reconciles `LoopDocs` once after all workspace Functionality providers have activated (suppressing intermediate per-provider reconciliations and cold-workspace reconciliations), and re-warming an unchanged capability surface dispatches zero `_plurnk` operations (#1442).

## §functionality-coordinator Workspace Functionality

One coordinator owns the common lifecycle across all Functionality families (`list | discover | add | replace | enable | disable | remove`), serialized per scope and family for both client actions (`<scope>.<family>.<verb>`) and the workspace `plurnk` tool.

| Verb | Contract |
|---|---|
| `list` | Project definitions, `origin`, winning `provenance` (`{ kind, source, reference? }`), `enabled`, and published outcome (`disabled` carrying `disabledBy: "host" \| "service" \| "workspace" \| "client" \| "model"`, `dormant`, `active`, `unavailable` with Problem, or `authorization-required`). Accepts `FunctionalityListQuery` (`{ query?, state?, origin?, offset?, limit? }`, {§client-collection-browsing}) and returns `{ family, definitions, offset, total, nextOffset? }`. Never expose secret values. |
| `discover` | Return inert candidates for the family's declared discovery inputs plus `cursor`/`limit` pagination (`{ family, candidates, total?, nextCursor? }`, {§client-collection-browsing}); never install, persist, or execute. |
| `add` | Admit, persist, prepare, and enable a local definition atomically (`201` created/override, `200` identical reapply, `409 alias-exists` on conflicting local definition). |
| `replace` | Whole-definition assignment to an explicit alias (`201` created/override, `200` existing local update; preserves existing enabledness; absent on content-addressed families). |
| `enable` / `disable` | Publish an available definition (retrying preparation if unavailable) or withdraw live capability while retaining the definition (`200`). |
| `remove` | Forget the local definition and enabledness override, restoring any inherited definition and its inherited enabledness (`200`). |

An adapter declares its exact mutable `scopes` (default `["workspace"]`; `["service", "workspace"]` for `mcp`, `skills`, and `personas`; `["service", "workspace", "session"]` for `env`; and `["workspace"]` for `schedule` and `members`), advertised on `ApplicationDaemonPolicy.familyScopes`. Only families declaring `"service"` register client-only daemon-wide `service.<family>.{list,discover?,add,replace?,enable,disable,remove}` actions (`scope: "daemon"`, `residency: "none"`, never exposed on the model `plurnk` tool surface). Every family resolves definitions monotonically across the four-tier origin ladder **`host → service → workspace → session`** (read-only external files and `PLURNK_<FAMILY>_*` env declarations carry `origin: "host"` and refuse removal with `409 alias-host-owned`; daemon-wide overrides on service-capable families persist in `service_module_state` with `origin: "service"` and refuse workspace/session removal with `409 alias-service-owned`; workspace and session overrides persist in `workspace_module_state` and `session_module_state`) and enforces a **downward-monotonic `disable` ceiling** across the total authority order **`host > service (client) > workspace (client) > workspace (model) > session (client) > session (model)`**: once an authority disables `<alias>`, no strictly lower authority may `enable`, `add`, `replace` (mask), `disable`, or `remove` `<alias>` (`403 https://problems.plurnk.xyz/functionality/alias-disabled`, naming `disabledBy`), and effective evaluation clamps any pre-existing inner override or local definition to `disabled` under the outer disabling authority (`disabledBy?: "client" | "model"` persists on disabled rows, defaulting omitted legacy rows to `"client"` and travelling across `WORK`/`FORK` session copies). Mutating a `service`-scope definition broadcasts `functionality/changed` with `workspaceId: null` and refreshes affected warm workspaces. Session-scoped state is copied on WORK/FORK with `inherited` provenance and serializes on the session lane without workspace exclusivity. Publication atomically replaces state and runtimes via {§module-lifecycle}, running the coordinator's and adapter's synchronous `publish` callbacks (with composable undo on rollback) followed by `commit`.

### §functionality-replacement Mutation verbs, addressing, and replacement

- **Replacement**: validates the complete definition without merging omitted fields; disabled candidates persist without preparation; failed admission, preparation, or publication keeps the prior publication and returns the exact Problem; `authorization-required` publishes its handoff (`202`).
- **Content-addressed families (`addressing`)**: `add` admits all definitions in the body or none, returning `definitions` in body order; `replace` is not served; `enable`, `disable`, and `remove` take the family's select input and report the resolved `alias`.
- **Discovery advertisement**: the coordinator builds `discover` schemas strictly from the adapter's declared `FunctionalityDiscoverQuery` inputs plus coordinator-owned `cursor` and `limit` pagination ({§client-collection-browsing}): `source` (required) + optional `query` for `skills`, `rule` (empty allowed) for `schedule`, `query` (empty allowed) for `mcp`, `query` (required) for `members`, and `query`+`source` (empty allowed) for `env` and `personas`. Unserved or missing required inputs fail `400 arguments-invalid`; invalid local cursors fail `400 cursor-invalid`.

### §configuration-repair-path Definition resolution, provenance, and repair path

Named definitions replace whole from the highest-precedence source or scope without field-level inheritance; `ENABLED` controls resolve independently ({§env-knob}). Provenance reports only the winning definition's source (`environment` key, `SKILL.md` path, or `mcp.json` path + JSON Pointer) and is derived on inspection.

Invalid optional configuration never removes the agent's repair environment:

- Optional startup integrations (observability), invalid model/child selectors, invalid effect/file-creation/approval policies, invalid retention settings, invalid executor probes, and unresolved family configurations record `engine:configuration` Notices (`configuration_unavailable` naming `key` and `owner`, exposed on `configurationNotices()` for operator surfaces without injecting host configuration paths or knobs into model `## Notices` or `mcp:///plurnk/<family>.json` tool descriptions) while keeping the client interface, unaffected families, and repair tools operational.
- Affected operations return `503 daemon:configuration/configuration-invalid` (or the family's exact configuration Problem) without guessing fallbacks.
- Corrected sources resolve immediately on inspection and restore capabilities on the next publication.

### §functionality-inspection Inspection, preparation visibility, and hot-load

- **Inspection is not demand**: `list` and `discover` never acquire residency, join preparation, reconcile docs, or extend warm timers; enabled definitions not yet prepared by a resident publication project as `dormant`, carrying adapter `coldOutcomes` `detail` when provided.
- **Preparation visibility**: `workspacePreparationStatus(workspaceId)` and `workspace/preparation` broadcast `{ workspaceId, preparation: [{ family, phase: "preparing" | "publishing", alias, since }] }` until settlement.
- **Hot-load (`refreshIfChanged`)**: turn admission checks out-of-band sources under the workspace gate before packet assembly (ordering `mcp` before `skills`) and republishes when enabled definitions or tracked content changed or a resident definition is `unavailable` (suppressing `functionality/changed` when an `ifChanged` probe leaves definitions and outcomes unchanged).
- **Configuration discovery roots**: `PLURNK_SERVICE_ROOTS` (comma list of `project`, `plurnk`, `global`, `system`; default `project,plurnk,global`) selects which `.agents`, `$XDG_CONFIG_HOME`, and opt-in `$XDG_CONFIG_DIRS` roots are read (`<project>/.agents`, `$XDG_CONFIG_HOME/plurnk`, `$XDG_CONFIG_HOME/agents`, `~/.agents`, and `$XDG_CONFIG_DIRS/{plurnk,agents}`). Adapters may also expose a `scheme` facet (`env://`, `mcp://`, `members://`, `schedule://`) claiming a path subtree.

### §env-functionality Environment family and env scheme

Environment is a service-, workspace-, and session-scoped family (`env`). Ambient names admitted by the operator ceiling and non-reserved runtime env files across `PLURNK_SERVICE_ROOTS` (`<project>/.agents/.env`, `$XDG_CONFIG_HOME/plurnk/env`, `$XDG_CONFIG_HOME/agents/.env`, `~/.agents/.env`, nearest root winning) form `host`-origin defaults preceding `service` overrides (`service.env.*`), `workspace` defaults (`workspace.env.*`), and `session` overrides (`session.env.*`). `add` and `replace` bind `{ "value": "…" }` verbatim; `PLURNK_*` and provider credential names are refused at admission. `list` shows effective values and origins. `discover` exposes settable declarations from installed `.env.defaults` panels and `<project>/.env.example` (`query` matches name/comment; `source` filters by package or `.env.example`, failing `400 source-unknown` otherwise).

The `env` scheme exposes two referentially transparent coordinate scopes:

- `env:///NAME` addresses workspace scope (including unmasked `host`- and `service`-origin defaults): `READ` returns `404 entry-not-found` when `NAME` exists only in a session override (carrying bare `plurnk.read` `recovery` naming `env://<session>/NAME` when the calling model session holds that override); `FIND` (`env:///*`) lists workspace-effective names; `EDIT` and `KILL` (`remove` when workspace-owned, `disable` when `host`- or `service`-inherited) always act on workspace scope regardless of caller.
- `env://<session>/NAME` addresses explicit overrides in `<session>`: `READ` and `KILL` return `404 entry-not-found` when `NAME` exists only in `env:///NAME` (`READ` carrying bare `plurnk.read` `recovery` naming `env:///NAME`; `404 session-not-found` on missing `<session>`); `FIND` (`env://<session>/*`) lists only `<session>`'s overrides (`env://**` spans workspace and session scopes); `EDIT` sets the override on `<session>` (`400 value-whole` on line scopes; `400 name-invalid` / `target-required` on invalid coordinates).

### §functionality-model-projection Model projection, documents, and mutation settlement

Core registers one in-process `plurnk` runtime at boot (`resourcesPath: "/tools"`), publishing the workspace-admitted Core VM operations (`note`, `find`, `read`, `edit`, `copy`, `move`, `kill`, `work`, `fork`, `bare`, `wait`, `send`, `done`, `fail`), one declarative flat-state tool per Functionality family (`env`, `mcp`, `skills`, `personas`, `schedule`, `members`), `question` ({§question-tool}), and `storage` ({§storage-quota}), backed by generated docs at `mcp:///plurnk.md`, `mcp:///plurnk/<tool>.json`, and `mcp:///plurnk.json` (incorporating `docs/<family>.md` description body and boot-validated examples). Enabled, active definitions project generated session documents ({§session-scheme}); disabled or unavailable families project none.

Model invocations of `plurnk.<family>` settle in authored order before dispatch proceeds. All named families (`env`, `mcp`, `skills`, `personas`, `schedule`) publish `"alias"` uniformly across schemas, examples, responses, and refusals (while RENO input normalization `{§reno}` accepts `name`, `key`, `server`, and `id` as aliases for `alias`, strips vacuous `discover: false`, and unwraps `{ alias, definition: { ... } }` echoes of `list` items on families whose flat definition schema declares no `definition` field); `members` remains path-addressed (`path` as a single string or non-empty string array across `add`, `enable`, `disable`, and `remove`). An empty/`scope`-only body or a body containing only `FunctionalityListQuery` keys (`query`, `state`, `origin`, `offset`, `limit`) runs `list` ({§client-collection-browsing}), a `{ "alias": "<x>" }` body (+ optional `scope` or `FunctionalityListQuery` keys) on any named family performs read-only single-alias inspection (`200 { family, alias, definition }` when found, `404 alias-not-found` when absent), and a `discover` body runs `discover` — all as read effects (folding `alias` or `members` `path` into the family's primary discovery input when `discover: true` is paired with `alias`/`path`, stripping redundant `alias` when `discover` already supplies a string/object query on a family whose `discover` schema omits `alias`, and failing `400 arguments-invalid` naming `field: "discover"` and pointing to `{}` only when bare boolean `discover: true` is passed without a target input on a family with `emptyListsAll !== true`); non-`list` calls also normalize `origin` when it names a writable target scope (`"session"`/`"workspace"` -> `scope` on `env` when `scope` is unset or matching, and stripping redundant `"workspace"` on workspace-only families; {§reno}, {§parse-recovery}). Definition upserts (`add`/`replace`, including upserts carrying redundant `enabled: true` alongside definition payload properties), `enabled: boolean` without definition payload properties (`enable`/`disable`), `remove: true` (`remove`), and `schedule` `trigger`/`status` actions are host effects using normal proposals and the lease handoff in {§module-workspace-residency}; non-boolean `enabled` and non-`true` `remove` flags fail `400 arguments-invalid` naming the field and its boolean working form, and schema refusals on model operations populate `recovery` with the working `mcp({ server: "plurnk", tool: "<family>", arguments })` form of the resolved verb. When a model mutation publishes `authorization-required`, it emits an `authorization_required` notice (retained in `loop_notices` for `## Notices`) and settles immediately with the `202` `FunctionalityMutationResult` body (terminal execution status `200`) so sibling statements proceed unblocked while the client completes sign-in (`/mcp oauth <alias>` or Settings); when out-of-band sign-in later transitions that alias from `authorization-required` to `active`, open model loops (`100`, `102`, `202`) in the workspace receive an `authorization_completed` notice (superseding any unacknowledged `authorization_required` notice for that alias and waking `202`-parked sessions).

## §methods Application interface

`ApplicationPort` ({§application-session-observation}) is the in-process package dependency-direction seam implemented by `Daemon` and consumed by daemon modules (`@plurnk/plurnk-acp`, `@plurnk/plurnk-auth`, `@plurnk/plurnk-mcp`, `@plurnk/plurnk-schedule`):

| Area | Methods | Contract |
|---|---|---|
| Events & credentials | `serviceVersion`, `subscribeToEvents(handler, filter?) -> unsubscribe`, `credentials` | `serviceVersion` exposes `@plurnk/plurnk-service`'s installed package version; `subscribeToEvents` subscribes to {§notifications} with optional source-level `NotificationFilter` (`{ events?, workspaceId?, sessionId? }`; subscriber failures are logged and isolated); `credentials` exposes the daemon's {§credential-authority} (`face`, `publish`, `verify`). |
| Proposals & interactions | `pendingProposals(workspaceId)`, `resolveProposal(logEntryId, resolution, owner)`, `readWorkspaceProposalPolicy({ workspaceId })`, `setWorkspaceProposalPolicy({ workspaceId, policy })`, `readSessionProposalPolicy({ workspaceId, sessionId })`, `setSessionProposalPolicy({ workspaceId, sessionId, policy })`, `pendingClientInteractions(workspaceId)`, `resolveClientInteraction(interactionId, resolution, respondent, message?)` | Intersect durable pending rows with live waiters and return validated `ProposalProjection` / `ClientInteractionProjection` ({§proposal-projection}); validate workspace-scoped `owner` / `respondent` before delivering one `accept`, `reject`, `cancel`, or interaction payload; read or update workspace and session `ProposalPolicy` overrides (`{ policy, effective }`, {§proposal-disposition}; setting session `effective = "accept"` also settles open `review` proposals on that session). |
| Loop admission & cancellation | `runLoop({ workspaceId, sessionId, loopId?, prompt, source?, maxTurns?, proposalPolicy?, openPaths?, selector?, childSelector?, reply?, wake? })`, `messageAdmission({ workspaceId, address, body })`, `cancelDrain(sessionId, reason?)`, `cancelSession({ workspaceId, sessionId, reason? })`, `cancelLoop({ workspaceId, loopId, reason? })` | `runLoop` validates a model session (`origin="model"`), persists the prompt with the effective turn ceiling and optional per-loop `proposalPolicy` override, and returns status `100` (`action: "enqueued_new_loop" \| "injected_next_turn"`, terminal result via `loop/terminated`) or status `200` (`action: "published_passive"`, publishing in a `_plurnk` `maintenance` turn without waking or requiring a model route when `reply: false` and `wake` is `false`; `wake: false` with `reply !== false` fails `400 wake-required-for-reply`). `messageAdmission` checks the message address idempotency key ({§message-source-scheme}: `new`, `accepted` on identical body, or `422 message-address-reused` on different body; `runLoop` refuses repeats with `409 message-already-accepted` or `422`). `cancelDrain` begins durable structured cancellation; `cancelSession` awaits tree cancellation and stream reap ({§methods-workspace-create}); `cancelLoop` cancels one client operation loop and its attached executions ({§connection-lifecycle}). |
| Reads, client actions & extension actions | `readInbox`, `readOpenMessages`, `readStreams`, `dispatchClientAction`, `readLog`, `readEntry`, `readEntryChannel`, `writeEntry`, `deleteEntry`, `findEntries`, `openWorkspaceEntryDownload`, `listProviders`, `listModels`, `listModelProviders`, `listPersonas`, `listClientDisplayCapabilities`, `listModuleActions`, `invokeModuleAction` | `readInbox` returns unconsumed accepted messages ({§message-arrival}, {§application-session-observation}); `readOpenMessages` returns all unanswered accepted messages (`unanswered_messages`, unconsumed or published, {§message-completion}, {§loop-completion}). `readStreams` returns open subscriptions (`entryId`, `sessionId`, `target`, `openedAt`, causal `op`/`aside`/coordinates, and channels `{ channel, state, mimetype }`; {§subscriptions}, {§exec-lifetime}, {§channels}). `dispatchClientAction` runs parsed client statements as one client operation of `actor` ({§connection-lifecycle}). `readLog` reads newest-first by ids, recency (`sinceId`/`beforeId`, `PLURNK_SERVICE_LOG_READ_PAGE`/`MAX`), loop windows (`beforeLoopSeq`/`afterLoopSeq`/`lastLoops`), or exact `loopSeq`/`turnSeq`/`sequence`. `readEntry` and `readEntryChannel` return `EntryReadResult`, `writeEntry` writes or appends binary/UTF-8 `session://` / `workspace:///` Extended Storage entries with optional `expectedRevision` / `createOnly` CAS and SHA-256 `revision` (`ClientEntryWriteResult`, enforcing `507` quota and rejecting `file:///` or read-only schemes, {§workspace-entries}), `deleteEntry` removes a `session://` / `workspace:///` entry or channel exempt from `507` quota (`ClientEntryDeleteResult`, {§workspace-entries}), `openWorkspaceEntryDownload` opens raw byte streams and SHA-256 revisions across workspace/session entries, skill files, and message attachments (`WorkspaceEntryDownload`, {§workspace-entries}), and `findEntries` discovers virtual non-`file` scheme entries (`ClientEntryFindResult`; {§text-region}, {§scheme-address}, defaulting omitted `sessionId` to the workspace's `_plurnk` runtime session). `listModelProviders` projects every known provider's credential/configuration readiness (`ModelProvidersResult`) without disclosing secret values. `listPersonas` returns discovered workspace personas ({§persona-discovery}). `listClientDisplayCapabilities` composes sorted scheme ({§manifest}) and MIME ({§mimetype-discovery}) declarations ({§mcp-server-definition}). `listModuleActions` and `invokeModuleAction` expose setup-registered module actions checked against their registered scope. |

### §methods-workspace-create Workspace and session lifecycle

| Method | Contract |
|---|---|
| `createWorkspace({ name?, projectRoot?, settings? })` | Validate `settings` ({§operator-config-workspace-settings}), create or unarchive (`projectRoot` with no `name` under {§execution-output-identity}, {§machine-processes}) the workspace without minting a session or activating Functionality, and emit `workspace/created` when newly created. |
| `attachWorkspace({ workspaceId } \| { name } \| { projectRoot })` | Resolve an existing workspace by its `id`, `name`, or `project_root` (`404 workspace-not-found`, `400 identity-invalid`), minting, activating, and retaining no transport binding state. |
| `activateWorkspace({ workspaceId })`, `isWorkspaceResident(workspaceId)` | `activateWorkspace` ensures a cold workspace activates and publishes its complete capabilities once across concurrent demands ({§acp-session-owner}), leaving it warm under `PLURNK_SERVICE_WORKSPACE_WARM_MS`; `isWorkspaceResident` reports whether the workspace's capabilities are currently warm ({§module-workspace-residency}). |
| `createSession`, `forkSession`, `setSessionPersona`, `attenuateSessionCapabilityScope`, `readSessionVisibility`, `setSessionVisibility`, `readSessionCausalActors`, `registerSessionOwner`, `claimSessionOwner`, `ensureRuntimeSession` | `createSession` creates a model session (`parentSessionId` or `owner`, never both; optional `persona` binds `sessions.persona`, applies persona `model`/`effort` defaults, intersects `persona.scopes` with any requested `capabilityScope` under {§session-capability-scope}, and resolves initial `sessions.visibility` via `explicit ?? persona.visibility ?? PLURNK_SESSION_VISIBILITY`; {§session-ownership}, {§session-scheme}, {§persona-discovery}). `forkSession` branches a model session (`409 model-session-required`, inheriting `sessions.persona` and copying donor `visibility` and intersected `capability_scope` by value; optional `fromSessionId` selects a distinct model donor and optional `cursorId` cuts history at `"before:<L>/<T>/<S>"` or `"after:<L>/<T>/<S>"`, failing `400 cursor-invalid` on unknown or unsettled cursors; {§machine-processes}). `setSessionPersona` binds or clears (`null`) a model session's workspace persona (`404 persona-not-found`), monotonically tightening `sessions.capability_scope` to `intersectSessionCapabilityScopes(currentScope, personaScope)` when `persona.scopes` narrows the ceiling and applying `persona.visibility` when declared. `attenuateSessionCapabilityScope` normalizes and monotonically narrows `sessions.capability_scope` (`400 capability-scope-invalid`, `403 capability-escalation-forbidden` when `!isSessionCapabilitySubset(requested, current)`), announcing `session/policy`. `readSessionVisibility` and `setSessionVisibility` read or update `sessions.visibility` (`workspace \| actor`), announcing `session/policy`. `readSessionCausalActors` returns active non-default causal `ExteriorActorProfile[]` for a session or loop. `registerSessionOwner` declares an owner's `tools` and `interactive` flag (`_plurnk` reserved); `claimSessionOwner` claims a model session tree; `ensureRuntimeSession` returns `_plurnk`. |
| `renameWorkspace`, `setWorkspaceArchived`, `deleteWorkspace`, `setSessionArchived`, `deleteSession`, `storageStatus`, `reclaimStorage`, `usageStatus`, `setSessionTitle`, `cancelStream`, `rewindSession`, `listPrompts`, `listWorkspaces`, `workspaceDerivationStatus` | `renameWorkspace` updates the workspace name ({§execution-output-identity}). `setWorkspaceArchived` / `setSessionArchived` archive or unarchive (`409 live-work` over active work, `400 flag-invalid`; {§machine-processes}). `deleteWorkspace` permanently removes a quiescent workspace, its state directory, and optionally its confined project files while reclaiming freed pages (`409 live-work`; {§storage-quota}). `deleteSession` permanently removes a session and its subtree while reclaiming freed pages (`409 live-work`, `409 model-session-required`; {§storage-quota}). `storageStatus` and `reclaimStorage` inspect physical/logical quota accounting and trigger non-destructive SQLite/WAL reclamation ({§storage-quota}). `usageStatus` (`{ workspaceId?, days?, timeZone? }`, defaulting `days` to `PLURNK_SERVICE_USAGE_DAYS` `1..366` and `timeZone` to host local / `"UTC"`, failing `404 workspace-not-found`, `400 usage-days-invalid`, or `400 timezone-invalid`) and offline read-only `plurnk-service usage [--days=<n>] [--workspace=<name>] [--tz=<iana>] [--json]` return `ServiceUsageStatus` (`lifetime`, `window`, chronological `days`, and per-route `models` with exact vs. partial `{ usage, knownUsage, costUsd, knownCostUsd }` under {§provider-request-accounting}, counting user-authored root/branch `work_loops` as `prompts` without double-counting autonomous tool turns, `session://` child continuations, `schedule://` wakeups, orphan re-homes, or copied fork loops, and returning a zeroed summary without creating `plurnk.db` when absent). `setSessionTitle` stores a normalized title (`400 title-invalid`, `409 model-session-required`). `cancelStream` cancels one open stream subscription owned by a session (`{ entryId?, target?, coordinate? }`). `rewindSession` stops active session loops, post-cursor streams, and post-cursor spawned child sessions, reverses rooted file mutations after `cursorId` as a client operation, and truncates post-cursor session history while restoring pre-cursor curation projections ({§log-wire-format}). `listPrompts` returns client loop-seed prompts (`PLURNK_SERVICE_PROMPTS_PAGE`; {§message-arrival}). `listWorkspaces` and `workspaceDerivationStatus` inspect workspace metadata and derivation progress. |
| `readSession`, `listSessions`, `readSessionOverview`, `listSessionLoops`, `sessionAccounting`, `sessionGauge` | Inspect Session projections ({§application-session-observation} with `kind: "root" \| "fork" \| "work"` and `lifecycle`), workspace/daemon overview (`readSessionOverview` with `sessions`, `workspaces`, `omitted` under {§message-completion}), loop history (`listSessionLoops` with `invocation` under {§methods-invocation} and {§loop-completion}), tree request spend (`sessionAccounting` under {§provider-request-accounting}, {§tokenomics}), and latest packet gauge (`sessionGauge` under {§tokenomics}). |

- **Fold consistency**: when `runLoop` folds a prompt into an active or `202`-parked loop (`action: "injected_next_turn"`), existing durable `maxTurns` remains authoritative (a differing explicit `maxTurns` fails `409 turn-ceiling-conflict`), while an explicit `selector` or `childSelector` updates the session and open loop policy for the next turn boundary ({§session-model-selection}).
- **Open paths (`openPaths`)**: local paths or scheme URIs ({§path-syntax}) submitted with `runLoop` are persisted with the message (and travel with it on promotion under {§message-arrival}) and dispatched as `plurnk`-origin `READ`s on the turn that publishes the message (malformed URIs fail before admission).
- **Stateless binding & session-name admission**: workspace calls return only workspace identity (`workspaceId`, `workspaceName`, `projectRoot`, `projectLabel`); client modules own their own transport binding. Session creation and fork enforce {§session-scheme} so `_plurnk` cannot be forged or resumed as a model session.

### §question-tool Structured owner questions and interaction ring

Core publishes `plurnk.question` (`mcp:///plurnk.md` and `mcp:///plurnk/question.json`, `read` effect):

- **Form elicitation, timerless park & restart survival**: takes `{ text, options?, multi?, schema? }` (or `{ message, ... }` or `{ questions: [...] }` or MCP2 `2026-07-28` `{ message, requestedSchema }`), lowers high-level inputs into `{ message, requestedSchema }`, submits `ClientInteractionRequest` (`{ toolName: "question", mode: "form", message, requestedSchema }`) bound to its `exec:///plurnk/<id>` entry (`attributes.interactionId`), pauses on {§proposal-projection}, parks without a periodic poll timer (`wait_poll_at = NULL`) when no other obligation or explicit `wait({ seconds })` is held, survives graceful daemon restarts (`stopDaemon` + `recoverDaemonLifecycle`, {§session-causal-admission}), and writes the settled `ElicitResult` (`{ action: "accept", content? }`, `{ action: "decline" }`, or `{ action: "cancel" }`) verbatim to `results`.
- **Owner interaction visibility & unattended refusal**: `SessionOwners.referenceVisibility` ({§session-ownership}) hides interaction tool documentation from Turn 0, `FIND`, and `READ` (across catalog summaries, runtime Markdown summaries/invocations/sections, and JSON tool catalogs) for unattended or non-recipient sessions (while sessionless workspace projections retain the full catalog), and `DispatchAdmission` / `ClientInteractions` refuses unattended `plurnk.question` calls with `501 interaction-unsupported` ({§operation-results}).

### §session-model-selection Model catalog, session model selection, and effort

- **Model catalog (`listModels`) & provider readiness (`listModelProviders`)**: `listModels` (accepting optional `{ workspaceId }`) is a bounded local projection of the release-pinned Models.dev snapshot filtered to tool-calling (`toolCall: true`) models capable of invoking the universal `mcp` wire tool, with {§provider-configuration} and {§provider-effort} (`efforts` per route, optional USD-per-1M-token `cost`, optional `minInputPer1M`/`maxInputPer1M` input-price filtering, and `sort` across `selector | cost-asc | cost-desc | context-desc` with unpriced models last on price sorts; default configured-only, `availability: "all"` includes unconfigured causes; default page `50`, max `100`; zero provider activity). Non-tool-calling text models remain addressable by exact selector for toolless `bare` execution ({§model-catalog-projection}). `listModelProviders` (accepting optional `{ workspaceId }`) projects every known catalog and custom provider's `{ provider, providerName, ready, readiness, credentialKeys, baseUrlKey? }` with `{ key, secret, configured, origin?, source?, value?, editable }` entries (`origin?: "default" | "host" | "service" | "workspace"`) without disclosing secret values so clients can onboard credentials through `{service,workspace}.config.{set,unset}`.
- **Session model (`sessions.model_route_id`)**: seeded once for root model sessions from explicit selection or daemon default (modelless daemons stay unset); copied onto each new loop at enqueue and copied by value on `WORK`/`FORK` and `forkSession`. Bookkeeping sessions (`_plurnk`) have no model and fail `409 model-session-required`. Changing model, child override, or effort on a session with queued, running, or parked loops ({§session-loop-lifecycle}) atomically updates the session and its unfinished loops (`100`, `102`, `202`) and takes effect at the next turn boundary (terminal loops retain the policy they settled under); changing to a model whose calibrated curation budget ({§tokenomics}) cannot fit current context fails `413 context-exceeds-model-budget`.
- **Reasoning effort & effort source**: durable `Effort` ({§proposal-and-model-contracts}) member persisted atomically with model identity (`effort_source: "default"` when seeded from alias/provider config or inherited by a spawned child, `"explicit"` after `setSessionEffort` or `setSessionModel` with an explicit `effort`; projected as `effort` and `effortSource` on `ModelRoute`). Switching models without an explicit `effort` always derives the target route's configured default effort (`effort_source: "default"`). A distinct `child` model override uses its own configured default effort independently of the parent session's effort (`childSelector: null` / `inherit` continues inheriting parent model and effort by value).
- **Per-loop `selector` and `childSelector`**: `runLoop({ selector, childSelector })` and `setSessionModel` accept a declared alias, exact `<provider>/<model>` route, or comma-separated ordered failover chain ({§alias-parse}; `childSelector: null` means inherit; omitted on a new loop defaults to `PLURNK_MODEL_CHILD`, while omitted on an injection preserves the open loop's spawn policy), validating every candidate in the chain (`config check` and selection) and persisting explicit selections onto the session and any unfinished loops (`WORK`/`FORK`/`BARE` consume the spawning loop's effective spawn model at that turn).

### §methods-invocation Log entry wire, reasoning evidence, and invocation attribution

`readLog` and `log/entry` deliver `LogEntry` rows carrying `loopSeq`, `turnSeq`, `sessionId`, `sessionName` ({§machine-processes}), causal `source`, lifecycle `state` (`proposed | resolved | failed | cancelled`), and parsed JSON `attrs`:

- **Readable reasoning**: on a turn's first model operation row, nonempty admitted reasoning from `turn_sources` (`kind = 'reasoning' AND sequence = 0`, {§turn-source-resources}; falling back to `packet.assistant.reasoning` when no `turn_sources` row is present) projects as `reasoning` alongside `reasoningModelCallId` and `reasoningRequestSequence` (request attribution omitted on forked history; reasoning omitted on turns without readable reasoning).
- **`invocation` and `answering`**: every row that discharges an obligation projects `invocation` (the opener's log address: the execution for a stream observation under {§exec-stream}/{§subscriptions}, the first-message sender for a child conclusion under {§env-delta}, or the message-sending operation for a completion reply under {§message-arrival}/{§loop-completion}). Every reply delivered to the session whose operation sent the message projects `answering` naming that operation's log address.
- **Per-message causal `originMessageId`**: `_plurnk` `send` arrival rows derive `originMessageId` strictly from that message's own ACP message URI (`COALESCE(address, source)`); reply rows (`repliedToSources` non-empty) project `originMessageId` only when `repliedToSources` resolves to a single unique ACP message ID (omitting singular `originMessageId` on multi-message or non-ACP replies, and forwarding the same per-entry `originMessageId` onto `session/replied`); and other loop rows, proposals, and client interactions derive `originMessageId` from the single active unanswered message at that point in the loop (falling back to `loop.promptSource` only when unambiguous).

### §notifications Notifications: Watch transitions and runtime stream

`subscribeToEvents(handler, filter?)` delivers `(workspaceId, event, payload, notification)` over the 25-event discrete `DAEMON_NOTIFICATION_EVENTS` alphabet (`workspaceId` is `null` for daemon-wide broadcasts such as `workspace/created` before `toDaemonNotification` stamps `data.id`, `workspace/deleted`, `storage/changed`, `service/hibernating`, service-scoped `config/changed`, and service-scoped `functionality/changed`, while `notification` is the compact `DaemonNotification` envelope streamed over `GET /notifications` under {§http-host}). On `/notifications`, bearer admission follows the shared `admitBearerRequest` perimeter ({§credential-authority}), resolving both numeric `<workspaceId>` and symbolic `<workspaceName>` grants: capability-limited `files:*` principals without session/actor access receive only workspace, file-change (`workspace/file-changed`), and Extended Storage entry-change (`workspace/entry-changed`, including headless `projectRoot === null` workspaces without disclosing headless workspaces in `notifications/snapshot` `workspaces`, {§workspace-entries}) frames for granted workspaces (`404 workspace-not-found` outside grants and `403 insufficient_scope` on session-scoped paths, clearing session/proposal/interaction fields from `notifications/snapshot`), while `actor[:<workspace>]`-only principals (and non-admin subjects viewing `visibility === "actor"` sessions) are admitted on `/notifications[/<workspace>[/<session>]]` and strictly isolated to `admitted.subject` across both `notifications/snapshot` (sanitizing `opening` / `reply` excerpts not belonging to the caller, omitting `proposals` for `actor`-only principals, and filtering `interactions` to `targetActor.id === callerActorId`) and live SSE transitions (delivering only matching `session/replied`, `loop/started`, `loop/interaction`, matching `loop/gate-settled`, matching `schedule/changed` where `owner` or `assignee` equals `acp://<callerActorId>`, and `workspace/entry-changed` only when also holding `files:read`, while withholding cross-actor replies, cross-actor schedules, proposals, ungranted file/entry/config/storage changes, and other session events). `PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN` (empty default = same-origin only; `*` or one origin enables CORS) governs `OPTIONS` `204` preflight and `Access-Control-Allow-Origin` / `Access-Control-Allow-Methods: GET, HEAD, OPTIONS` / `Access-Control-Allow-Headers: Authorization, Last-Event-ID, Plurnk-Assume-Scope`, Watch mode self-heals cold starts and out-of-window `Last-Event-ID` cursors inline with `event: notifications/snapshot` (`PLURNK_SERVICE_NOTIFICATIONS_SESSIONS`, `PLURNK_SERVICE_NOTIFICATIONS_EXCERPT_CHARS`) while `?since=now` emits `event: notifications/resync` (`id: <epoch>:<latestId>`), and every frame validates against `DaemonNotificationEnvelope.json` ({§application-session-observation}). Full journal rows (`log/entry`), sub-turn streaming, and internal telemetry flow exclusively over in-process `subscribeToRuntimeStream(handler)` (`APPLICATION_RUNTIME_STREAM_EVENTS`) to protocol adapters (`plurnk-acp`, `plurnk-mcp`) and never enter the Watch ring buffer or `GET /notifications`:

| Channel | Event | Payload & trigger |
|---|---|---|
| Watch control (`GET /notifications`) | `notifications/snapshot`, `notifications/resync` | `{ reason: "initial" \| "restarted" \| "evicted" \| "malformed", epoch, latestId, workspaces, sessions, proposals, interactions, omitted }` on Watch cold start or out-of-window cursor; `{ reason: "restarted" \| "evicted" \| "malformed", epoch, latestId }` on `?since=now` out-of-window cursor. |
| Discrete (`subscribeToEvents` & `GET /notifications`) | `workspace/created`, `workspace/renamed`, `workspace/archived`, `workspace/deleted`, `workspace/file-changed`, `workspace/entry-changed` | Workspace lifecycle (`{ id, name, projectRoot, projectLabel }`, `{ id, name }`, `{ id, archivedAt }`, `{ id, name, deletedFiles, reclaimedBytes }`), workspace project-file mutations (`{ workspaceId, paths, source: "model" \| "client" \| "external", event: "create" \| "write" \| "move" \| "delete" \| "untrack", actor? }`; {§workspace-files}), and workspace Extended Storage entry mutations (`{ workspaceId, target, channel?, source: "model" \| "client" \| "_plurnk", event: "create" \| "write" \| "move" \| "delete", revision: string \| null, actor? }`; {§workspace-entries}). |
| Discrete (`subscribeToEvents` & `GET /notifications`) | `storage/changed`, `service/hibernating` | `{ state, usedBytes, quotaBytes, percent, reclaimableBytes, workspaceId? }` emitted on quota state transitions, quota limit changes, reclamation, or deletions ({§storage-quota}); `{ idleSince, nextWakeAt }` (`workspaceId: null`, `sessionId: null`) emitted immediately before self-hibernation under `PLURNK_SERVICE_IDLE_EXIT_SEC` ({§service-quiescence}). |
| Discrete (`subscribeToEvents` & `GET /notifications`) | `config/changed` | `{ workspaceId, scope: "service" \| "workspace", key }` when `service.config.{set,unset}` or `workspace.config.{set,unset}` mutates stored configuration (`workspaceId: null` at service scope), and `{ workspaceId: null, scope: "service", key: "*" }` after `SIGHUP` / `plurnk-service reload` refreshes the cascade and started modules. |
| Discrete (`subscribeToEvents` & `GET /notifications`) | `functionality/changed`, `schedule/changed` | `{ workspaceId, sessionId, family }` when a resident workspace or session Functionality family (`personas`, `members`, `env`, `skills`, `schedule`, `mcp`) mutates or refreshes changed state (cold residency activation and unchanged `ifChanged` probes stay silent), and `{ workspaceId, alias, event: "created" \| "updated" \| "triggered" \| "status" \| "removed", status: "open" \| "review" \| "done" \| "fail", owner?, assignee?, occurrence?, actor? }` when a workspace schedule definition or run transitions (filtered to matching `owner` or `assignee` for `actor`-only subscribers). |
| Discrete (`subscribeToEvents` & `GET /notifications`) | `session/created`, `session/archived`, `session/deleted`, `session/titled`, `session/policy`, `session/replied` | Session lifecycle (including optional `persona`, `visibility`, and `capabilityScope` on `session/created`), subtree archive/delete (`{ id, sessionIds, archivedAt }`, `{ id, sessionIds }`), normalized title updates, `{ sessionId, model, childModel, persona?, visibility?, capabilityScope? }` policy/persona/visibility/attenuation changes, and `{ workspaceId, sessionId, workspaceName, sessionName, loopId, loopSeq, op: "send" \| "done" \| "fail", origin?: "model" \| "_plurnk", target?, uri: "log:///<coordinate>/<op>", reply: ApplicationSessionReply, hasData?, attachments?: [{ uri, name, mimeType, contentHash, target? }], repliedToActors?, repliedToMessageIds?, originMessageId? }` when a model `send`/`done`/`fail` reply settles (`200` or `499`, including attachment-only and `outputSchema` `data`-only completions, `reply.excerpt` bounded to `PLURNK_SERVICE_NOTIFICATIONS_EXCERPT_CHARS`, full body/JSON readable via `entry.read({ target: uri })`, and each attachment downloadable via `GET /acp/<workspaceId>/entries?target=<att.uri>`) or when `model` or `_plurnk` (`schedule://`) dispatches a proactive `send({ target: "acp://<id>", ... })` (`target: "acp://<encoded-id>"`, `completion: 200`; {§message-completion}, {§acp-actor-directory}). |
| Discrete (`subscribeToEvents` & `GET /notifications`) | `loop/started`, `loop/parked`, `loop/proposal`, `loop/interaction`, `loop/gate-settled`, `loop/terminated` | `{ sessionId, loopId, loopSeq, opening?, session?, actor?, actors? }` (`opening` bounded to `PLURNK_SERVICE_NOTIFICATIONS_EXCERPT_CHARS`, `session` carrying the current `ApplicationOverviewSession` summary so Watch stores materialize woken omitted sessions without reconnects, and `actor`/`actors` naming any verified causal exterior actors opening the loop) when `#runClaimedLoop` enters `102`, `{ sessionId, loopId, loopSeq, status: 202 }` when `#completePark` parks at `202`, `ProposalProjection` / `ClientInteractionProjection` when dispatch opens a gate ({§proposal-projection}), `{ kind: "proposal", sessionId, loopId, logEntryId, decision, outcome } \| { kind: "interaction", sessionId, loopId, interactionId, action }` when a review proposal or interaction settles, and `{ sessionId, loopId, loopSeq, result, hitMaxTurns, turnIds, usage, attributions, terminatedAt }` once all turn gates and reaped streams ({§exec-lifetime}) settle ({§application-session-observation}, {§provider-request-accounting}, {§tokenomics}, {§emission-admission}). |
| Discrete (`subscribeToEvents` & `GET /notifications`) | `stream/concluded`, `notice/event` | Subscription close (`{ entryId, sessionId, target, subscriptionId, scheme, result, summary, wakeAction, loopSeq?, turnSeq?, sequence? }`; {§exec-stream}) and user-facing `Notice`s (`!isRuntimeTelemetryNotice(notice)`). |
| Runtime stream (`subscribeToRuntimeStream` only) | `log/entry`, `workspace/preparation`, `loop/packet`, `stream/event`, `reasoning/event`, `runtime/telemetry` | `{ entry: LogEntry }` when a non-proposed row commits or a proposed row reaches terminal settlement ({§proposal}) before `loop/terminated`, transient `{ workspaceId, preparation }` ({§functionality-inspection}), `{ sessionId, loopId, loopSeq, packetCount, gauge }`, channel byte/state deltas (`{ entryId, sessionId, target, channel, state, contentLength, mimetype?, loopSeq?, turnSeq?, sequence? }`; {§channels}, {§text-region}), balanced `start/content/end` reasoning deltas ({§turn-source-resources}), and internal lifecycle/derivation/turn/progress notices (`isRuntimeTelemetryNotice(notice)`). |

### §session-external-reference External session references

A module's `(namespace, reference)` identifies one durable model session (`readSessionReference` inspects without creating; `ensureSessionReference` atomically allocates a folderless workspace and root model session under {§execution-output-identity} if absent; `bindSessionReference` binds `(namespace, reference)` to an existing model session idempotently or fails `409 reference-conflict` when bound to a different session; `unbindSessionReference` removes an explicit `(namespace, reference)` binding without deleting the session; `listSessionReferences` lists references in a workspace). While bound, the association cannot be updated in place and is cascade-removed on session deletion.

### §connection-lifecycle Client operations and their connection lifetime

Client operations (`dispatchClientAction`, executions, typed statements, `rewindSession` file reversals) journal in the workspace's `_plurnk` session (`origin: "client"`, `source: null`) in the workspace's Functionality ({§actor-boundary}), each in its own administrative loop (`promptSource` set to the acting person's canonical address under {§message-arrival}) and isolated cancellation scope (`cancelLoop` cancels only that operation and its attached executions; {§session-causal-admission}):

| Frame | Model session | Client operation in `_plurnk` |
|---|---|---|
| Proposals & clarifications | Reviewed/answered by the session's owner ({§session-ownership}) | Proposals need no self-review ({§proposal-disposition}); client interactions fail at once as unsupported |
| Workspace resources & `env://` | `env://<session>/NAME` session overrides above `env:///NAME` workspace defaults | `env:///NAME` workspace layer directly (`_plurnk` keeps no session overrides; {§env-functionality}) |
| Voice (`SEND`, `WORK`) | Session's own voice; `WORK` spawns a child session | Acting person's voice; `WORK` to a new session starts a root model session owned by that person |
| Context session (`log:///`, `FORK`) | Session's own log | Reads (`READ`/`FIND`) and branches (`FORK`) `contextSessionId`'s log; client writes (`KILL`/`MOVE`) fail `403` ({§scheme-surface}); without `contextSessionId`, `log:///` is `404 log-unaddressed` and `FORK` is `404 fork-unaddressed` |

---

## §packet-assembly Packet assembly

```mermaid
flowchart LR
  S["1-2. System: definition, system-policy"] --> L0["3. User: initial log / log/<coord>"]
  L0 --> EH["4. Alternating assistant (mcp toolCalls) & tool (paired receipts) + following user log"]
  EH --> LT["4b. User: trailing log/<coord> + 5-9. Status clump (git, budget, session, work, notices)"]
  S & L0 & EH & LT --> TR["SchemeRegistry.transformSections(drafts, ctx)"]
  TR --> AD["PacketSections.assertDrafts -> Provider.generate(request)"]
```

`PacketBuilder.buildRequestPacket` projects session state into ordered `PacketSectionDraft` items (`{ name, slot, header, content }`), pipes the draft array through `SchemeRegistry.transformSections(drafts, ctx)` in registration order, validates the result with `PacketSections.assertDrafts`, and emits the `ProviderMessage[]` wire envelope:

| Order | Section `name` | Wire `slot` | Header / shape |
| --- | --- | --- | --- |
| 1 | `definition` | `system` | Contents of `plurnk-contracts/plurnk.md` (read fresh per loop start and wake) |
| 2 | `system-policy` | `system` | Concatenated contents of `PLURNK_SERVICE_POLICY` when explicitly set, or `$XDG_CONFIG_HOME/agents/AGENTS(.local)?.md`, `~/.agents/AGENTS(.local)?.md`, and `$XDG_CONFIG_HOME/plurnk/AGENTS(.local)?.md`, followed by any project-tier `<projectRoot>/AGENTS(.local)?.md` and session-tier `session://<session>/AGENTS.md` |
| 3–4 | `log`, `log/<coord>`, `emission-history/<coord>`, `tool-result/<callId>`, `tool-error/<callId>` | `user` / `assistant` | Initial retained log records (`## Log`) through the first replayed turn's emission row (preserving a leading `user` message), then for each replayed turn an `assistant` `emission-history/<emission-coordinate>` section (`toolCalls` JSON items, omitting synthetic `log/<emission-coordinate>` `user` stubs on subsequent replayed turns), one contiguous block of `tool-result/<callId>` / `tool-error/<callId>` sections per replayed `mcp` call (projected on the wire as `role: "tool"` messages), followed by any `log/media/<coord>` `user` captions for native attachments produced by that turn and any following `log/<coord>` `user` records |
| 5 | `members` | `user` | `## Members` JSON (`{"members": N, "rules": R, "autoAdd": <boolean>, "rootNonMembers": {"files": F, "dirs": D}, "git": {"branch": <string\|null>, "unborn"?: true, "ahead": N, "behind": N, "staged": N, "unstaged": N, "untracked": N}\|null}`) on rooted workspaces (omitted when headless or `PLURNK_SERVICE_PROJECT_ROOT_BASE=none`) |
| 6 | `budget` | `user` | `## Log Curation` JSON gauge (`tokens`, `budget`, `percent`, and pressure `largest`) |
| 6b | `storage` | `user` | `## Storage Quota` JSON gauge (`state`, `usedBytes`, `quotaBytes`, `percent`, `breakdown`, `workspace?`, `largest`) emitted only when daemon or workspace storage state is `pressure` or `exceeded` ({§storage-quota}) |
| 7 | `session` | `user` | `## Session` JSON (`{"path": "session://<name>", "parent": <address\|null>, "loop": L, "turn": T, "owner": {"address": "<owner>", "interactive": <boolean>}, "turns"?: {"used": U, "max": M, "remaining": R}}`, {§child-orientation}) |
| 8 | `work` | `user` | `## Open Work` JSON (`{"sessions": [...], "streams": [...], "messages": [...]}`; always present with `[]` when empty) |
| 9 | `notices` | `user` | `## Notices` JSON array (`Notice[]`, one schema-projected object per line; omitted when empty) combining durable `loop_notices` and unacknowledged one-turn log notices (`loops.notice_log_cursor`), acknowledged once a completed emission call returns |

Wire message grouping: Message 1 is `system` (`1–2`); Message 2 is `user` (initial retained `log` records through the first replayed turn's emission row); each replayed turn emits one `assistant` message (`toolCalls`) followed contiguously by one `tool` message per replayed `mcp` call (never split by `user` media sections) and then any `log/media/<coord>` or subsequent `user` `log/<coord>` message; the final `user` message carries any trailing `log/media/<coord>` / `log/<coord>` segment and the status clump (`5–9`), with `PacketWire.userCachePrefixes` recording the exact `chars` or `parts` boundaries isolating each historical `user` message's pre-emission `log` prefix and the final `user` message's leading `log`/`log/<coord>` prefix before the trailing status clump (`5–9`) for explicit conversation-cache providers ({§provider-sdk-boundary}).

### §emission-history Emission history and paired receipts

`PLURNK_SERVICE_EMISSION_HISTORY` selects how prior turns in the session replay as `assistant` `toolCalls` and `tool` receipt messages:

| Value | Contract |
| --- | --- |
| `all` (default) | Replays every eligible prior turn in the session (including across loops) that still has at least one surviving operation |
| `latest` | Replays only the immediately preceding completed model inference turn in the session (never falling back to an earlier turn if that turn has no surviving operations) |
| `none` | Renders all retained log records in a single `user` `log` section without `assistant` turn replay |

Eligibility and paired-receipt rules:

- **Admitted content turn**: A turn is eligible for emission-history replay when it produced an admitted content program and has an active emission row (`ops://<session>/<loop>/<turn>`), including on turns where valid statements executed alongside recoverable syntax errors. Each dispatched content operation records its `emissionIndex` ordinal in the turn's frozen canonical program; fan-out receipts retain that same ordinal.
- **Paired receipt & curation replay**: In a replayed turn (`emission-history/<emission-coordinate>`, immediately after Turn 0's leading `## Log` emission row or directly after any preceding `user` / `tool` message on subsequent turns, with eligible turns whose operations were all retired or transient omitting their `ops://` stub), the `assistant` message carries every surviving active operation (`active_log_entries`) in program order as a structured `WireToolCall` (`id: "call_<L>_<T>_<ordinal>"`, `name: "mcp"`, `arguments: PlurnkParser.toMcpCall(statement)`). When the turn's persisted `assistantRaw.wire` carries provider continuity metadata (`replay` with `{ api, provider, model, thinking?, textSignature? }` and/or per-call `thoughtSignature`), `OperationHistory` records `RequestPacket.assistantReplay["emission-history/<emission-coordinate>"]` outside section text weight ({§tokenomics}) and `PacketWire.packetToWireMessages` rehydrates `ChatMessage.replay` and matching `WireToolCall.thoughtSignature` fields for provider replay ({§provider-request-authority}). Each replayed `mcp` call pairs with its immediately following `role: "tool"` message (`tool-result/<callId>` or `tool-error/<callId>`), rendering `### log:///<L>/<T>/<A>/<leaf>` headings and retaining retrieval/tool output, landed edit context windows, problem details, extents, and status codes while omitting the authored request body and aside so they are never duplicated on the wire.
- **No synthetic turns**: Unexecuted operations after a stop boundary ({§op-methods-op-dispatch}) or exhausted rejected turns produce no emission-history pair.

### §tokenomics Tokenomics: one room, one gauge, one rule

```mermaid
flowchart TD
  W["Content write: weight = ceil(chars / 2) in content_store / entry_channels / log_entries"] --> P["Packet render: weight = whole packet weight<br/>tokens = curatable log weight (weight - floorWeight)"]
  M["Model limits: contextWindow, maxInputTokens, outputBudget, outputFloor"] --> C["inputCapacity = min(maxInputTokens, contextWindow - outputBudget)<br/>inputWall = min(maxInputTokens, contextWindow - outputFloor)"]
  S["Latest settled emission sample: offset = weight - reported"] --> B["Whole budget = max(0, inputCapacity + offset)<br/>Curation budget = max(0, wholeBudget - floorWeight)<br/>Wall estimate = max(0, weight - offset)"]
  P & B --> F{"Result fits budget - tokens?"}
  F -->|yes| OK["Admit full result"]
  F -->|no| R413["413 result-exceeds-budget receipt (line READ keeps fitting prefix)"]
  B & C --> WL{"Estimate or provider.assessRequestCapacity > inputWall?"}
  WL -->|no| GEN["Submit to provider (if over curation ceiling: emit budget_exceeded notice)"]
  WL -->|yes| W413["Terminate loop 413 engine/context/window-overflow"]
```

| Mechanism | Contract |
| --- | --- |
| Curation ruler (`contentWeight`) | `ceil(chars / 2)` computed at write time and stored in `entry_channels.weight` (alongside generated `entry_channels.lines`) and `log_entries.weight` (over canonical `LogBody`; bodyless rows weigh `0`), keyed by SHA-256 `content_hash` in `content_store`. |
| Binary sniff | Filesystem acquisition inspects the first `8192` bytes for `NUL` (`\0`) when the path extension is not already binary, classifying `NUL`-containing files as `application/octet-stream` so raw binary bytes never enter text curation weight. |
| Window partition | `inputCapacity = min(maxInputTokens, contextWindow - outputBudget)` reserves `outputBudget` (`PLURNK_PROVIDERS_OUTPUT_BUDGET`); `inputWall = min(maxInputTokens, contextWindow - outputFloor)` reserves `outputFloor` (`PLURNK_PROVIDERS_OUTPUT_FLOOR`). When model limits are unknown, `inputCapacity` stays `null` (never fabricated). |
| Calibrated offset | The latest settled emission sample fixes additive `offset = weight - reported` (falling back to the same model's most recent sample across loops/sessions, else `0`) over complete rendered packet `weight`. The whole-packet allowance is `wholeBudget = max(0, inputCapacity + offset)`, the curatable room is `budget = max(0, wholeBudget - floorWeight)` (subtracting the non-curatable packet floor `floorWeight` across `definition`, `system-policy`, non-log extensions, `git`, `budget`, `session`, `work`, and `notices`, clamped at `0` when `wholeBudget` cannot hold a positive curatable room), and the provider wall estimate is `max(0, weight - offset)`. |
| Packet gauge (`## Log Curation`) | Reports `tokens` (curatable log weight `max(0, weight - floorWeight)` across `log`, `log/*`, `emission-history/*`, `tool-result/*`, `tool-error/*`, active `attachments`, and any gauge expansion above the neutral floor; `0` when no curatable rows or attachments are active), `budget` (`turns.usage_curation_budget >= 0`), `percent = floor(100 * tokens / budget)` (omitted when `budget = 0`), and—when `tokens > PLURNK_SERVICE_BUDGET_PRESSURE * budget` or the heaviest eligible active log row meets `PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS` (`> 0`)—`largest`: the top `PLURNK_SERVICE_BUDGET_LARGEST_ITEMS` heaviest rendered log rows (`{path, tokens}`, excluding omitted `emission` stubs, unanswered Open Messages, Turn-1 `_plurnk` initialization rows, and `_plurnk`-origin `mcp://` and `skill://` reference seeds). |
| Result context fit (`413 result-exceeds-budget`, `PLURNK_SERVICE_READ_MAX_TOKENS`) | A retrieval or execution result is admitted whole only if its weight fits within `max(0, budget - tokens)` (after reserving receipt weights for remaining batch operations and the turn's emission record) and, for model `READ`s, any configured `PLURNK_SERVICE_READ_MAX_TOKENS` ceiling (`-1` uncapped). Otherwise it records `413 https://problems.plurnk.xyz/engine/context/result-exceeds-budget` (naming `exceeds single-read limit (<readMaxTokens> tokens)` with `readMaxTokens` when `PLURNK_SERVICE_READ_MAX_TOKENS` is the binding ceiling, or `exceeds remaining budget (<remaining> tokens)` otherwise); for a line-scoped `READ`, the receipt includes at most one preview page (`PLURNK_SERVICE_PREVIEW_LINES`) of fitting anchored prefix lines so oversized `range: "1,-1"` reads never stuff the remaining session window. |
| Over-budget notice (`budget_exceeded`) | When assembled curatable `tokens > budget` (or whole `weight > wholeBudget` when `budget = 0`) at turn start, the engine emits a `budget_exceeded` notice (`source: "engine:capacity"`, `level: "warn"`, `message`: ``"Context exceeds budget; new `read` and `find` bodies fail `413` until `log:///` items are retired or moved."``, `directive`: `'mcp({ server: "plurnk", tool: "kill", aside: "...", arguments: { path: "log:///..." } })'`) into that packet's `## Notices` and live `notice/event`, without writing a `log_entries` row, and still submits the turn if it remains under `inputWall`. |
| Context wall (`413 window-overflow`) | When the calibrated wall estimate or `provider.assessRequestCapacity` exceeds `inputWall`, the loop terminates immediately without calling the provider (`413 https://problems.plurnk.xyz/engine/context/window-overflow`). |
| Client gauge pairs | `loop/packet.gauge` and `loop/terminated.usage` carry two distinct pairs: `curationWeight` / `curationBudget` (curatable log weight `curationWeight`—falling back to `weight` on pre-`021` packets—and curatable room `usage_curation_budget` from the latest packet-bearing model turn) and `contextTokens` / `contextCapacity` (from the latest settled emission call; `null` when unknown, never divided or conflated). |
| Pre-I/O provider ledger | Every provider call persists a `provider_requests` row beneath `model_calls` and `turn_attempts` before network I/O begins; `plurnk-digest` exports each payload to `requests/<id>.json`. |
| Loop terminal statuses | `100` queued, `102` running, `202` parked on a live obligation (`WAIT`, child session, open stream, or pending reply), `200` completed, `413` budget/window overflow, `429` turn allowance (`PLURNK_SERVICE_MAX_TURNS`) exhausted, `499` cancelled, `500` strike threshold (`PLURNK_SERVICE_MAX_STRIKES`), `504` loop/exec timeout (`PLURNK_SERVICE_LOOP_TIMEOUT_MS`), `508` cycle strike (`PLURNK_SERVICE_MIN_CYCLES`, `PLURNK_SERVICE_MAX_CYCLE_PERIOD`, `PLURNK_SERVICE_MAX_STRIKES`). |

### §env-delta Environment delta and lineage observation

Before building each turn's packet, the engine performs a lossless pull over the workspace occurrence journal in `(session.cursor, highWater]` and appends observed occurrences into the observer's `log_entries` (`origin: "_plurnk"`, `source: "session://<producer>"` or a subsystem token such as `"file"`), advancing the session's cursor.

| Producer / surface | Visibility rule |
| --- | --- |
| Workspace commons (`workspace:///...`) | `EDIT`, `COPY`, `MOVE`, and entry `KILL` on shared workspace entries broadcast to every existing session in the workspace (with landed bodies suppressed on passive delta rows so observers see coordinate/extent metadata without unasked payload bulk). |
| External passive streams (`<scheme>:///...`) | `appendPassiveStream` ({§stream}) records an occurrence (`source: "<scheme>"`, scoped to `sessionId` when supplied or broadcast across the workspace when omitted) coalesced in place in `ambient_events` while unobserved (`id > MAX(sessions.ambient_event_cursor)`). Before each turn's packet, unobserved passive-stream growth across `(session.cursor, highWater]`—plus any pre-existing non-empty workspace-broadcast or session-scoped passive stream not yet observed by the session—coalesces into at most one initially visible `origin="_plurnk"` `READ` row (`source: "<scheme>"`, curatable at `log:///...`) per stream channel per turn, slicing the unobserved trailing window (`max(firstLine, lastObservedLine + 1, after - PLURNK_SERVICE_PREVIEW_LINES + 1)..after` on `append`, or the trailing preview page on `replace` / initial observation, bounded by `PLURNK_SERVICE_PREVIEW_CHARS`) without mutating or auto-folding prior rows, and degrading under {§tokenomics} arrival context-fit to born-folded with `attrs.unfit` when oversized. |
| Direct child activity | A child session's resolved `2xx`/`3xx` (excluding `204` and `304`) `EDIT`, `COPY`, `MOVE`, `SEND`, exec, `WORK`, `FORK`, and non-log `KILL` occurrences are visible only to its direct parent session (`parent_session_id`), never to siblings or grandparents; child failures reach the parent only upon child loop termination. |
| Direct child termination | When a direct child loop terminates, its parent receives a bounded initially visible `READ` of `ops://<child>/<loop>` summarizing the child's conclusion. |
| Passive observation posture | Environment-delta rows enter the observer's log passively for the next turn and never wake or force a new loop on an idle session. |

---

## §packet Packet shape

| Mechanism | Contract |
| --- | --- |
| Content-addressed packet storage | Each distinct rendered block is stored once in `contents` by SHA-256 hash; turn composition lives in `turn_sections` and `turn_section_items` (`content_id`), written atomically through the `turn_inference_evidence` view (`INSTEAD OF` trigger, storing `assistantRaw: null` on `turns.packet` when `model_call_responses` holds the response) and read through the `turn_packets` view (coalescing `assistantRaw` from the accepted `model_call_responses` row) as `StoredPacket` (`{ weight, curationWeight?, attributions, attachments?, assistantReplay?, assistant?, assistantRaw? }`). Unreferenced blocks are reclaimed by `retention_collect_contents`. |
| Preview page rule (`PLURNK_SERVICE_PREVIEW_LINES`, `PLURNK_SERVICE_PREVIEW_CHARS`) | Unasked sizes—unscoped `READ` or `FIND`, arrived peer messages, non-stream passive environment deltas, and concluded structured JSON execution stream channels (`application/json`, `*/*+json`)—render their first page (`"1,N"` of `<total>` lines or character preview), while other concluded stream outputs, automatic passive-stream observations ({§env-delta}), and unscoped `passive` stream `READ`s render their trailing page (`"<start>,<total>"` of `<total>` lines or trailing character preview, {§exec-stream}, {§stream}), without line-edit hash prefixes; model-authored bodies (`NOTE`, `WAIT`, `SEND`, `WORK`, `FORK`, exec stdin/body) and explicitly scoped reads (`"a,b"`, `"-k,-1"`, `"1,-1"`, or `pattern`) render their full requested span. |

### §message-arrival Message arrival, reply delivery, and containment

```mermaid
sequenceDiagram
  participant Caller as Sender (person / session://<peer> / acp://...)
  participant Inbox as Target session inbox & log
  participant Loop as Target session loop
  Caller->>Inbox: SEND / WORK (exterior path UUID + short key_path message://<session>/<key>)
  Inbox->>Loop: Publish inbound SEND row (origin="_plurnk" or "user", attrs.kind="message")
  Loop->>Caller: plurnk.send({ target: "message://<session>/<key>", ... }) reply delivered once to sender / ACP v2 session stream
  Note over Inbox,Loop: Completion barrier: loop cannot finish 200 while unpublished arrivals or wake-revision drift remain
```

| Invariant | Contract |
| --- | --- |
| Dual identity (`path` vs `key_path`) | Every message keeps its exterior protocol UUID as durable `path` (`409` on address conflict) and receives a short session-local `key_path` (`message://<session>/<key>`, where `<key>` is a sequential zero-padded base-62 ordinal `00`..`ZZ` rolling over to `100` windowed per `(session, principal)`, prefixed with `<handle>_` from `evidence.actorPrefix` when a non-default `ExteriorActorProfile` is present, else `<principal>_` when `COALESCE(source, address)` names an exterior `acp://` or `mcp://` actor other than `operator`, `anonymous`, `client`, or `owner`) for packet display and model replies. |
| Arrival log row | Publishing an inbox message appends an inbound `SEND` row to the recipient's log (`origin: "_plurnk"` with `attrs.kind: "message"`, optional `attrs.event: true` when admitted with `kind: "event"` alongside `ApplicationInboxMessage.kind: "event"`, `source: "session://<sender>"` or `acp://<id>/...`, optional non-default `attrs.actor: { id, handle, name? }` projected onto `meta.actor` and `## Open Work` message pointers, or `origin: "user"` when operator-authored; on obligating Open Messages where no explicit per-message `outputSchema` was supplied, `MessageDelivery` defaults `evidence.outputSchema` to the recipient session's active `sessions.persona` `outputSchema` when resolved ({§persona-discovery}); when `evidence.outputSchema` is present, materializes `message://<session>/<key>#schema` as formatted `application/json` and sets `attrs.outputSchema` / `meta.outputSchema` inline when serialized length `<= PLURNK_SERVICE_TOOL_PARAM_CHARS` or to `"message://<session>/<key>#schema"` otherwise). Passive arrivals (`reply: false, wake: false`) publish immediately in a `_plurnk` `maintenance` turn on idle (`AdministrativeLoop`, preserving `work_loops` lifecycle) or `202`-parked loops, fold onto `100`/`102` loops without waking (flushing in a trailing `maintenance` turn before `200`/`202` settlement), apply `{§tokenomics}` arrival context-fit whenever a model route is configured (landing oversized passive payloads born-folded with `attrs.unfit`), render in `## Log`, and are skipped by orphan recovery (`loops_settle_mailbox_on_terminate`). |
| Single reply delivery | `plurnk.send({ target: "message://<session>/<key>", ... })` delivers the reply once to the original native sender or ACP v2 client stream (`acp://...`), and when authored as a `client` operation ({§connection-lifecycle}), to the assigned session as well; when a child session replies to a parent-delegated `WORK` prompt, conclusion delivery occurs through the parent's `ops://<child>/<loop>` termination `READ`. |
| Loop containment and completion barrier | Messages attach only to unresolved loops (`100`, `102`, `202`, enforced by `loop_messages_open_loop_only` and `loop_messages_rehome_open_loop_only`). Final loop completion (`200`) atomically requires all arrived inbox messages to be published into the session log and the loop's observed wake revision to equal the session revision; any arrival that lands after the last turn's snapshot withholds `200` and continues, and any terminal transition atomically settles or re-queues remaining mailbox entries via `loops_settle_mailbox_on_terminate` ({§loop-completion}). |

### §operation-results Operation results, notices, and problem codes

| Channel | Contract |
| --- | --- |
| Uniform error channel | Every operation or turn-rail failure in an accepted turn is recorded durably in `log_entries` with `status_rx >= 400` and RFC 9457 Problem Details in `rx` (actionless turn rails use `op = 'error'`); there is no `error://` scheme or `errors` packet section. Active dispatched `mcp` operations (`active_log_entries`, `attrs.emissionIndex` integer) replay in `role: "tool"` (`tool-error/<callId>` or `tool-result/<callId>`) without duplicate `## Notices` entries when paired; unpaired stateful `>= 400` rows remain in `active_log_entries` (`## Log`) and emit a one-turn `LogCoordinate` pointer notice, while stateless `>= 400` refusals and `204`/`304` mutation no-ops have `active = 0` and emit a one-turn inline notice (plus a one-turn `warn` `log_curated` notice when an active `200` `log:///` `kill` retires an unanswered Open Message, {§log-history-projection}). |
| Self-explaining log row | Each active log row carries its canonical `log:///<L>/<T>/<A>/<leaf>` coordinate ({§log-wire-format}), target URI, status (omitting routine `200` on wire headers), extents, and Problem Details (`type`, `title`, `status`, `detail`) in place. |
| Notices (`## Notices`) | Durable loop notices in `loop_notices` plus unacknowledged log-derived notices after `loops.notice_log_cursor` (excluding error/no-op rows paired in `emission-history`) render in `## Notices`, broadcast live via `notice/event` (`level: "error" \| "warn" \| "info"`), and advance/delete only after a completed emission call returns. Packet rendering emits a compact `Notice[]` JSON array matching `Notice.json` (`level`, `kind`, `source`, plus normalized non-empty `directive`, `message`, `position`) with one object per line directly under `## Notices`, and omits the section completely when empty. |
| Notice kinds | Includes problem-code slugs, `log_curated`, `member_added`, `no_match`, `not_modified`, `budget_exceeded`, `final_turn`, `continued_without_note`, `open_messages_unresolved`, `authorization_required`, `authorization_completed`, `output_truncated`, `output_unaccounted`, `provider_unavailable`, `provider_recovered`, `loop_status` (`status`, `loopSeq`, `waitUntil`, `packetCount`, `claimedAt`), and `turn_awaiting_model` / `turn_generated` (with turn wire accounting). |
| Diagnostic observation | Problem `detail` and notice messages report only what the producer read, what it did with it, and where, plus the working form of a refused construct; they never speculate on author intent or cause. |
| Unregistered scheme recovery | Addressing an unknown scheme returns `501 https://problems.plurnk.xyz/engine/dispatcher/scheme-not-found` and lists `Registered schemes: <comma-separated names>.` |

#### Dispatch Problem Codes

| Code | Status | Contract |
| --- | ---: | --- |
| `target-required` | 400 | *OP* requires a target path. Recovery: `mcp({ server: "plurnk", tool: "<op>", aside: "...", arguments: { path: "..." } })` (or `{ target: "session://<name>", text: "..." }` for `send`). |
| `target-cardinality` | 400 | *OP* *operand* matched *n* resources; expected one. Recovery: Name one source and one destination per pair. |
| `scheme-not-found` | 501 | Scheme '*name*' is not registered. Recovery: `Registered schemes: *names*.` |
| `headers-unsupported` | 400 | *op* on '*scheme*' does not accept `headers` (for `kill`, recovery names `mcp({ server: "plurnk", tool: "kill", aside: "...", arguments: { path: "<target>" } })`). |
| `remote-unsupported` | 400 | `kill` on '*scheme*' does not accept `remote`. Recovery: `mcp({ server: "plurnk", tool: "kill", aside: "...", arguments: { path: "<target>" } })`. |
| `operation-not-implemented` | 501 | Scheme '*name*' does not implement *op* (or exec). |
| `entry-read-not-implemented` | 501 | The '*scheme*' scheme does not provide entry reads. |
| `entry-write-not-implemented` | 501 | The '*scheme*' scheme does not provide entry writes. |
| `entry-delete-not-implemented` | 501 | The '*scheme*' scheme does not provide entry deletion. |
| `channel-delete-not-implemented` | 501 | The '*scheme*' scheme does not provide channel deletion. |
| `scheme-handler-threw` | 500 | The '*scheme*' scheme did not produce a result for *op*. |
| `exec-source-not-data` | 501 | Scheme '*name*' is not a data source for an execution. |
| `writer-forbidden` | 403 | Writer '*origin*' cannot modify scheme '*name*'. |
| `spawn-prompt-empty` | 422 | *op* has no prompt text. Recovery: `mcp({ server: "plurnk", tool: "<op>", aside: "...", arguments: { text: "..." } })`. |
| `message-not-found` | 404 | No accepted message exists at *address*. |
| `message-not-owned` | 403 | *address* belongs to `session://*owner*`; *op* addresses only this session's messages ({§message-completion}). Recovery, when an Open Message exists on this loop: `mcp({ server: "plurnk", tool: "<op>", aside: "...", arguments: { target: "message://<session>/<key>", text: "..." } })`. |
| `message-not-published` | 409 | *address* is queued in this session's inbox and has not been published in a turn packet yet ({§message-completion}). |
| `deadlock-detected` | 409 | `wait` would close an obligation cycle with no active work (`session://a -> ... -> session://a`); every session in the cycle is parked waiting on another ({§loop-completion}). Recovery, when an Open Message exists on this loop: `mcp({ server: "plurnk", tool: "done", aside: "...", arguments: { target: "message://<session>/<key>", text: "..." } })`. |
| `send-target-required` | 400 | *op* has no target when multiple messages are open, when `send`/`fail` or a payload-bearing `done` runs in a loop with zero published messages, or when a non-empty reply encounters multiple published messages from distinct sender principals. Recovery, when candidate messages exist: `mcp({ server: "plurnk", tool: "<op>", aside: "...", arguments: { target: "message://<session>/<key>", text: "..." } })`. |
| `edit-collision` | 409 | edit collided with the current resource state ({§edit}). |
| `edit-target-required` | 400 | A line-anchored edit requires a target resource. |
| `kill-target-required` | 400 | kill requires a target path. |
| `kill-target-scheme-required` | 400 | kill target requires a scheme. |
| `session-not-found` | 404 | Session '*name*' does not exist in this workspace. |
| `entry-operation-unsupported` | 400 | kill requires an entry-bearing target; '*scheme*' does not provide one. |
| `coordinate-invalid` | 400 | '*to*' is not a log coordinate ({§log-wire-format}). Recovery: Name the coordinate as `<loop>/<turn>/<item>`, as the log shows it. |
| `coordinate-not-found` | 404 | No log entry exists at `log:///*coordinate*` ({§log-wire-format}). |
| `project-root-required` | 400 | Rollback restores files, and this workspace has no project root ({§log-wire-format}). |
| `resource-scheme-required` | 400 | Resource selection requires an address. |
| `channel-required` | 400 | The '*scheme*' scheme has no default channel. Recovery: Address a named channel with a URI fragment. |
| `binary-source-unsupported` | 415 | Channel #*name* is binary and its scheme keeps no bytes to transfer. |
| `fork-unaddressed` | 404 | This client operation acts for no session, so fork has no log to branch ({§connection-lifecycle}). |
| `fork-donor-not-found` | 404 | Donor session '*name*' does not exist in this workspace ({§session-scheme}). |
| `donor-busy` | 425 | Donor session '*name*' has active work ({§session-scheme}). Recovery: `mcp({ server: "plurnk", tool: "wait", aside: "...", arguments: {} })`. |
| `cursor-invalid` | 400 | Cursor '*cursorId*' is not a valid, existing, or settled fork boundary in the donor session ({§machine-processes}). |
| `session-name-conflict` | 409 | Session '*name*' already exists in this workspace. Recovery: `mcp({ server: "plurnk", tool: "send", aside: "...", arguments: { target: "session://*name*", text: "..." } })` ({§session-scheme}). |
| `no-operation` | 422 | The turn performed no operation ({§engine-rails}). |
| `send-target-not-a-recipient` | 400 | The addressed scheme is not a send recipient. |
| `invalid-expression-syntax` | 400 | The parser's diagnostic for a malformed `mcp` tool call or statement in an admitted turn. |
| `unreadable-pattern` | 400 | The pattern reader's diagnostic for an unreadable matcher. |
| `attachment-address-invalid` | 400 | An attachment selects one exact resource address. |
| `output-schema-invalid-definition` | 400 | `outputSchema` (on `work`, `fork`, `send`) or `schema` (on `bare`) is not a valid JSON Schema 2020-12 object, or `send` combines `outputSchema` with `reply: false` or a non-session recipient. |
| `output-schema-invalid` | 422 | `done` settling an `outputSchema`-bound Open Message omitted a payload, emitted invalid JSON, or failed schema validation (`target`, `schemaPath`, optional `issues`, leaving the Open Message unresolved). |
| `structured-output-unsupported` (`providers`) | 422 | `bare` with `schema` targets a model whose catalog entry declares `structuredOutput === false` (refused before opening a `ModelCall`) or whose upstream endpoint rejects native structured output with HTTP `400`/`422`; names `<provider>/<model>` and states that `work` sessions validate `outputSchema` via `done #json` on any tool-calling model ({§provider-failure-normalization}). |

#### Loop and Context Problem Codes

| Code | Status | Condition |
| --- | ---: | --- |
| `result-exceeds-budget` | 413 | A result exceeds the remaining log budget or `PLURNK_SERVICE_READ_MAX_TOKENS`; detail names its size, token weight, the binding ceiling (`remaining budget` or `single-read limit`), and delivered portion ({§tokenomics}). |
| `result-payload-too-large` | 413 | Operation payload exceeds SQLite's row or string length limit. |
| `window-overflow` | 413 | The packet exceeds the model's window ({§tokenomics}). |
| `loop-timeout` | 504 | The loop exhausted its active execution allowance. |
| `strike-threshold` | 508 / 500 | Repetition crossed the strike threshold (508), or another strike source crossed it (500), under {§engine-rails}. |
| `loop-running` | 425 | The addressed execution has not concluded. |
| `loop-cancelled` | 499 | The loop was cancelled; detail preserves the cancellation reason. |
| `loop-threw` | 500 | The loop failed outside its operation result contract: *cause*. |
| `narration-failed` | 500 | Filesystem divergence narration failed before its operation turn settled. |
| `provider-contract-violation` | 502 | The provider failed without returning its required Problem Details. |
| `active-session-limit-reached` | 508 | The workspace's active sessions reach its configured limit. |

#### Content, Transfer, and File Problem Codes

| Code | Status | Contract |
| --- | ---: | --- |
| `handler-crashed` | 415 | The *mimetype* content handler failed on *key*: *cause*. |
| `line-anchor-unsupported` | 400 | The representation at *target* does not publish line anchors (or the scheme does not support textual edit ranges). |
| `line-anchor-invalid` | 400 | A line anchor in the marker is malformed or names no current line ({§line-anchors}). |
| `channel-not-found` | 404 | The addressed channel does not exist at *target* (`availableChannels` lists declared channels). |
| `binary-read-unsupported` | 415 | The representation at *target* is binary and cannot be rendered. |
| `pattern-unapplicable` | 422 | The pattern could not be applied to *target*. |
| `pattern-empty-match` | 422 | The regex pattern matches the empty string at every character position ({§edit-pattern}). |
| `move-region-overlap` | 409 | move cannot insert a whole channel into itself and then remove that channel. |
| `mimetype-mismatch` | 415 | copy or move cannot write '*source-mimetype*' into a '*destination-mimetype*' channel. |
| `binary-region-unsupported` | 415 | Channel #*name* is binary and cannot receive a textual region. |
| `copy-destination-exists` | 409 | copy or move destination *address* already contains different content. |
| `proposal-apply-missing` | 500 | The source scheme accepted its move proposal without applying the source mutation. |
| `line-anchor-collision` | 409 | read coordinates collided with current content at *target*. |
| `invalid-file-url` | 400 | The native file-URL diagnostic, or `File URL path must not include NUL characters.` ({§scheme-address}). Recovery: `Use a project-relative path (path/to/file) or file:///<absolute-path>.` |
| `edit-empty` | 400 | edit requires at least one statement. |
| `edit-format-invalid` | 422 | The edit produces invalid *mimetype*: *cause* ({§edit}). |
| `edit-batch-mismatch` | 400 | The edit batch spans multiple resources. |
| `line-marker-required` | 400 | edit of an existing file or entry requires `range` or `pattern` ({§edit}). Recovery: `mcp({ server: "plurnk", tool: "edit", aside: "...", arguments: { path: "<path>", range: "@start,@end", text: "..." } })`. |
| `creation-batch-conflict` | 409 | Multiple edit operations attempted to create the same file or entry. |
| `member-read-only` | 403 | The mounted member '*path*' is read-only. |
| `path-names-no-file` | 403 | The spelling '*path*' does not name a file: it is empty, or it names a directory. |
| `path-occupied-by-nonmember` | 403 | A non-member file already occupies '*path*'. |
| `path-outside-workspace` | 403 | A symlink on '*path*' resolves outside the namespace. |
| `binary-write-unsupported` | 415 | A text edit cannot author binary '*mimetype*'. |
| `file-create-excluded` | 403 | A members exclusion (`!_glob_`) covers '*path*'. |
| `file-create-gitignored` | 403 | Active Git policy ignores '*path*', and no members definition includes it. Recovery: `mcp({ server: "plurnk", tool: "members", aside: "...", arguments: { path: "<path>" } })`. |
| `file-materialization-limit` | 413 | The file or proposed file content exceeds the materialization byte limit (`PLURNK_SERVICE_FILE_MATERIALIZE_MAX_BYTES`). |
| `entry-content-limit` | 413 | Entry channel content exceeds SQLite's row or string length limit. |
| `entry-not-found` | 404 | `No file exists at '*path*'.` where disk occupancy is probed, `No member of this workspace is at '*path*'.` where membership alone is consulted, or `No entry exists at *target*.` on virtual schemes. |
| `body-channel-required` | 400 | A file write requires a body channel. |
| `write-failed` | 500 | Publication or its settlement failed; distinguishes an unpublished write from an already-published one. |
| `creation-rollback-failed` | 500 | Incorporating a newly created file failed, and rollback was incomplete. |
| `creation-incorporation-failed` | 500 | Incorporating a newly created file failed; its exclusive creation was rolled back. |
| `materialization-failed` | 500 | The file was written to disk but could not be registered. |
| `delete-failed` | 500 | Deletion or projection settlement failed; distinguishes an undeleted file from an already-deleted one. |

#### Execution, Entry, Client, and Functionality Problem Codes

| Code | Status | Contract |
| --- | ---: | --- |
| `stream-not-found` | 404 | No execution exists at the requested address. Recovery, when the id holds an execution under another runtime or carries a `/` channel suffix ({§exec}): names the stored `exec:///<runtime>/<id>` address (and `#<channel>` fragment when a channel segment was appended). |
| `executor-not-registered` | 400 | No executor or MCP service named '*runtime*' is registered for this session. Carries `requestedRuntime`, `executors`, `retryable: false`, and no `recovery` (`executors` surfaced as `Available runtimes: [...].` on inline refusal notices when non-empty; {§log-history-projection}). |
| `target-not-registered` | 404 | Runtime '*runtime*' has no registered target '*target*'. Carries `runtime`, `availableTargetCount`, `retryable: false`, no `recovery`, and optional `matchingTargets` (up to `PLURNK_SERVICE_MATCHING_TARGETS_MAX` delimiter-, suffix-, or substring-matched registered targets when `> 0`, surfaced as `Matching targets: [...].` on inline refusal notices; {§tools-resource-materialization}, {§log-history-projection}). |
| `runtime-unavailable` | 501 | Executable tool '*runtime*' is unavailable; detail includes the availability diagnostic. |
| `target-classification-failed` | 500 | The execution target could not be inspected; detail includes a bounded cause. |
| `source-content-unavailable` | 422 | The source scheme did not supply execution content. |
| `stream-entry-write-failed` | 500 | The execution's stream entry could not be created. |
| `program-is-a-tool` | 404 | The command exited 127 and names a registered tool of another runtime ({§exec}). |
| `executor-did-not-conclude` | 500 | The executor did not produce a terminal result. |
| `execution-cancelled` | 499 | Execution was cancelled by the service. |
| `executor-invalid-result` | 500 | The executor returned an invalid operation result. |
| `executor-threw` | 500 | The executor failed outside its operation result contract. |
| `entry-narration-failed` | 500 | An executor entry could not be materialized or narrated. |
| `read-target-required` | 400 | read requires a log coordinate. |
| `coordinate-malformed` | 400 | The log coordinate '*path*' is malformed. Recovery: `Use log:///<loop>/<turn>/<seq>.` |
| `log-unaddressed` | 404 | This client operation acts for no session, so `log:///` names no log ({§connection-lifecycle}). |
| `kill-failed` / `curation-failed` | 400 | The log target '*path*' (or glob '*glob*') is malformed ({§log-kill-scope}). |
| `session-target-required` / `workspace-target-required` | 400 | edit requires a `session://` or `workspace:///` target. |
| `workspace-authority-unsupported` | 400 | A `workspace:///` address takes no authority. Recovery: `Use workspace:///<path>.` |
| `binary-edit-unsupported` | 415 | The #*channel* channel is binary and cannot be edited. |
| `message-not-implemented` | 501 | send does not deliver messages to *scheme* entries. |
| `session-entity-not-editable` / `workspace-entity-not-editable` | 400 | `session://<name> addresses a session actor, not an entry.` / `A workspace entity is not an editable entry.` Recovery: `mcp({ server: "plurnk", tool: "edit", aside: "...", arguments: { path: "session://<name>/<path>", text: "..." } })` / `mcp({ server: "plurnk", tool: "edit", aside: "...", arguments: { path: "workspace:///<path>", text: "..." } })`. |
| `message-empty` | 400 | send has no message text or attachments. |
| `scope-unsupported` | 400 | A session send takes no scope. |
| `control-address-invalid` | 400 | The operation requires an authority-only session control address. Recovery: `Use session://<name>.` |
| `named-session-required` | 400 | A session entry, find, or deliverable read requires a named session. Recovery: `Use session://<name>/<path>.`, `Use session://<name>/*.`, or `Use session://<name>.` |
| `emission-curated-whole` | 422 | `An emission record cannot be line-trimmed.` Recovery: `mcp({ server: "plurnk", tool: "kill", aside: "...", arguments: { path: "log:///<coordinate>" } })`. |
| `entry-exists` | 409 | An entry already exists at the addressed resource. |
| `invalid-expression` | 400 | The full-text or graph matcher expression is invalid. |
| `delete-target-required` | 400 | kill requires a target path. |
| `interaction-not-pending` | 409 | The requested client interaction is not pending. |
| `interaction-unsupported` | 501 | No recipient implements the requested tool for this session. |
| `recipient-mismatch` | 403 | Only the interaction's recipient may answer it. |
| `interaction-response-invalid` | 400 | The response does not satisfy the pending interaction's schema. |
| `invalid-body` | 400 | `question arguments must be a JSON object.` or `question requires non-empty text (and valid options or schema when supplied).` |
| `offset-invalid` | 400 | An entry offset is not a nonnegative safe integer. |
| `userinfo-not-allowed` | 400 | An entry target URL contains userinfo. |
| `action-threw` / `dispatch-threw` | 500 | The client action or Plurnk actor failed outside its operation result contract: *cause*. |
| `operation-cancelled` | 499 | The client operation was cancelled: *reason* ({§connection-lifecycle}). |
| `message-already-accepted` | 409 | The message address was already accepted in this workspace. |
| `message-address-reused` | 422 | The message address was already accepted in this workspace with other words. |
| `source-not-running` | 409 | The originating task is not running; no message was admitted. |
| `loop-not-open` | 409 | The named loop is not an unfinished recipient of the session; no message was admitted. |
| `service-starting` | 503 | The PLURNK service owns this listener but has not admitted its client interface yet. |
| `route-not-found` / `request-target-invalid` / `method-not-allowed` / `route-failed` | 404 / 400 / 405 / 500 | Listener routing errors for missing routes, invalid request URLs, unsupported HTTP methods on reserved probes, or uncaught route handler failures. |
| `configuration-invalid` | 503 | The owning configuration reader's diagnostic, naming the invalid key. |
| `name-reserved` / `value-invalid` / `source-unknown` | 400 | Environment Functionality validation (`*alias*` reserved, non-string value, or unknown catalog package `*source*`). |
| `query-invalid` / `headless` / `definition-invalid` | 400 / 409 / 400 | Members Functionality validation. |
| `workspace-not-found` / `workspace-busy` / `state-not-json` | 404 / 409 / 400 | Workspace lookup, concurrent capability lock conflict, or non-JSON module state. |
| `not-configured` / `provider-unavailable` | 501 / 503 | Session has no configured provider or `*route*` failed instantiation. |
| `effort-unsupported` / `effort-invalid` / `context-exceeds-model-budget` | 409 / 400 / 413 | Session effort or model budget validation ({§session-model-selection}). |
| `model-session-required` / `name-conflict` | 404 / 409 | Operation requires a model session, or the session name is already taken. |
| `offset-channel-required` / `target-invalid` / `range-not-satisfiable` | 400 / 400 / 416 | Channel offset, target URI, or 1-based line range validation (including lines `< first_line` evicted by stream head rotation, {§stream}). |
| `invalid-stream-target` / `scheme-not-passive-stream` / `passive-stream-read-only` | 400 / 400 / 403 | Passive stream producer target validation (must use an external non-core `<scheme>:///...` namespace) and model `kill` refusal on external passive streams ({§stream}). |
| `proposal-not-pending` / `proposal-decision-unrecorded` / `proposal-policy-failed` / `handler-unavailable` / `proposal-apply-threw` | 409 / 500 / 500 / 410 / 500 | Proposal settlement and application errors ({§proposal}). |
| `scope-cancelled` | 499 | The session scope was cancelled: *reason*. |
| `runtime-owner-reserved` / `owner-not-found` | 409 / 404 | Session owner registration or lookup errors ({§session-ownership}). |
| `verb-unknown` / `arguments-not-json` | 400 | Functionality lifecycle verb or JSON object body validation. |
| `alias-disabled` | 403 | `'*alias*' is disabled ...` (`https://problems.plurnk.xyz/functionality/alias-disabled`, carrying `alias` and `disabledBy: "host" \| "service" \| "workspace" \| "client"`; {§functionality-coordinator}). |
| `exclusion-client-protected` | 403 | `Members exclusion '*alias*' is configured by user or host policy; model '*verb*' was refused.` ({§membership-auto-add}). |
| `quota-exceeded` | 507 | Daemon or workspace storage usage meets or exceeds quota after emergency reclamation (`https://problems.plurnk.xyz/storage/quota-exceeded`; {§storage-quota}). |

#### Pinned Wording

| Sentence | Arises when |
| --- | --- |
| `Nothing is in flight. Continuing.` | An untimed or zero-second `WAIT` (or one whose turn carries unobserved receipts, a reply `send`, a turn failure, or already-resolved Open Messages, or a premature terminal) with no live work and no pending completions ({§session-wait-timing}). |
| `Pending results are ready. Continuing.` | A `WAIT` with no live obligations while closed streams or concluded children/replies still have undelivered results queued for the next turn boundary ({§session-wait-timing}). |
| `All Open Work resolved; <X> unread log <receipt\|receipts> delivered above.` (with `directive`: `Respond with no tool calls (or only a note) to conclude.`) | Resolved messages with unobserved results ({§loop-completion}). |
| ``Context exceeds budget; new `read` and `find` bodies fail `413` until `log:///` items are retired or moved.`` (with `directive`: `mcp({ server: "plurnk", tool: "kill", aside: "...", arguments: { path: "log:///..." } })`) | Over-budget notice ({§tokenomics}). |
| ``Final model turn (`turns.remaining = 0`); unresolved Open Messages terminate `429` after this response.`` | Final permitted model turn (`maxTurns > 1`, `turns.remaining = 0`) with unresolved Open Messages ({§child-orientation}, {§operation-results}). |
| ``No `note` taken on previous turn.`` (with `directive`: `mcp({ server: "plurnk", tool: "note", aside: "...", arguments: { text: "..." } })`) | Continuing (`102`) model turn executing at least one operation other than `wait` or `plurnk.question` and zero `note` operations while `PLURNK_SERVICE_NOTE_REASONING_TOKENS > 0` and the turn's reasoning token weight (positive wire `reasoningTokens`, else weighed `assistant.reasoning`) meets `PLURNK_SERVICE_NOTE_REASONING_TOKENS`, with unresolved Open Messages, remaining context fit, no output truncation, no over-budget mandate, no recoverable parse errors, and no failed operation (`status >= 400`) ({§operation-results}). |
| `Context window overflow: the packet exceeds the model's window.` | Context wall ({§tokenomics}). |
| `No recipient implements '<tool>' for this session.` | Session owner is not interactive or does not declare the required client tool ({§proposal-projection}, {§question-tool}). |
| `The stream was cancelled by kill.` | Stream terminal after `kill` ({§stream-control}). |
| `The execution at ops://<session>/<loop> has not concluded.` | Bare `READ` of a running session's result (`425`). |
| `The child provider failed.` | Child's provider failure read back by its parent. |

### §share Share export, online backup, and candidate runtime

| Command / surface | Contract |
| --- | --- |
| `plurnk-service backup [<source.db>] <dest.db> [--force] [--json]` | Creates an atomic, permission-hardened (`0600`), WAL-consistent restorable online backup of `<source.db>` (defaulting to the configured `plurnk.db`) into `<dest.db>` via SQLite `VACUUM INTO` followed by `PRAGMA quick_check` integrity verification, refusing to overwrite an existing destination unless `--force` is supplied or to target the active database/sidecars, and reporting external operator files (`config-secrets.enc`, `.config-key`, `.env`) that live outside `plurnk.db`. |
| `plurnk-service share [<file.db>] [<folder>]` (`npm run share`) | Snapshots `<file.db>` into a temporary file via `VACUUM INTO` (never reading or locking the live database in place) and writes an unredacted `plurnk-digest` forensic report into `<folder>` (default `$PLURNK_SERVICE_SHARE_FOLDER` or `$XDG_STATE_HOME/plurnk/shares/share-<UTC-stamp>`). Supports `--workspace=<id>` to scope export to one workspace and `--requiem` to run the post-session forensic interview. |
| `GET /share` & confined `workspace.share` | Authenticated HTTP `GET`/`HEAD` `/share[?format=sqlite\|digest-tar][&workspace=<name>\|workspaceId=<id>]` ({§http-host}) streams consistent off-main-thread `VACUUM INTO` snapshots (`format=sqlite`, whole database only) or `.tar.gz` digest archives (`format=digest-tar`, whole database or single workspace) even when storage quota is `exceeded`. Server-local `workspace.share` enforces `ProjectRootPolicy` (`403 share-folder-forbidden` under `PLURNK_SERVICE_PROJECT_ROOT_BASE=none` or `PLURNK_SERVICE_FILE_CREATE_SCOPE=none`; `403 share-folder-confined` outside `PLURNK_SERVICE_PROJECT_ROOT_BASE`) and `StorageAccounting` write admission (`507 quota-exceeded`). |
| Candidate pinned runtime (`npm run candidate`) | Copies every workspace package's published `files` projection into `<state>/runtime` so the daemon and `plurnk-digest` execute from a pinned, self-contained runtime tree unaffected by subsequent working-tree edits. |

### §tools-resource-materialization Executable tool, scheme, skill, and members resources

The workspace Functionality Coordinator materializes self-documentation, skills, and file-membership rules at deterministic URIs:

| Surface | Materialized URIs & contract |
| --- | --- |
| Executable tools | Materializes `plurnk` tool and execution operation (`sh`, `js`, `python3`) summaries on `mcp:///plurnk.md` (with `<percent-encoded-target>.json` schemas and `mcp:///plurnk.json` catalog) and MCP/external runtime reference pages at `mcp:///<runtime>.md` (or `plurnk:///<runtime>.md` when the executor omits `resourcesPath: "/tools"`). Pull-tier multi-tool runtime pages (`runtime !== "plurnk"`) project non-trivial parameter descriptions under each tool entry bounded to `PLURNK_SERVICE_TOOL_PARAM_CHARS` code points (`0` disables) and append `Schema: <scheme>:///<runtime>/<percent-encoded-target>.json` whenever `inputSchema` constraints, extra multi-paragraph tool details, or truncated parameter descriptions are elided ({§executor-discovery}); Turn-0 `## Summary` (including single-tool runtime witnesses' compact parameter signature notes) and `mcp:///plurnk.md` stay one-line compact indexes. At Turn 0, the engine seeds `plurnk.find({ path: "mcp:///*.md", range: "1,-1" })`, `plurnk.read({ path: "mcp:///plurnk.md", range: "1,-1" })`, `plurnk.read({ path: "mcp:///plurnk/done.json", pattern: "$.examples" })`, and `plurnk.read({ path: "skill://plurnk/pattern.md", pattern: "//table[1]" })`. Header-only runtimes end their summary aside with `(invocation only)`. |
| Scheme reference pages & computed session JSON | Materializes extension scheme reference cards at `plurnk:///<scheme>.md`, and serves computed read-only `application/json` projections `plurnk:///status.json` and `plurnk:///recent.json` for the bound session (`404 session-unaddressed` when unaddressed; `400 plurnk-entry-computed` on write), shared with `/mcp` `resources/read`. |
| Bundled `plurnk` skill | Served through the `skill://` scheme at `skill://plurnk/SKILL.md`, with flat reference chapters at `skill://plurnk/{configuration,copy-move,https,pattern,session}.md`, configuration references and artifacts at `skill://plurnk/configuration/{.env.defaults,extensibility.md,models.md,notifications.md,plurnk.service,plurnk.socket,plurnk.plist,plurnk.nginx.conf}`, package specifications/types for installed `@plurnk/*` packages at `skill://plurnk/packages/<package>/SPEC.md` and `skill://plurnk/packages/<package>/dist/**/*.d.ts` (excluding `@plurnk/plurnk-service/dist/**`), and installed `@agentclientprotocol/sdk` `package.json` plus declarations under `dist/{v2,transports,core,mcp}/**/*.d.ts` and `dist/protocol-router.d.ts` (excluding `**/zod.gen.d.ts`) at `skill://plurnk/packages/@agentclientprotocol/sdk/{package.json,dist/**/*.d.ts}`. |
| File membership (`members` Functionality family) | Configured via `PLURNK_MEMBERS_<alias>=<glob>` (`!glob` excludes; gated by `PLURNK_MEMBERS_ENABLED` and `PLURNK_MEMBERS_<alias>_ENABLED`), operated via `workspace.members.<verb>`, `plurnk.members(...)` (`list`, `discover`, `add`, `enable`, `disable`, `remove`), or `members:///<glob>` (`READ`, `EDIT`, `KILL`), confined by `PLURNK_SERVICE_PROJECT_ROOT_BASE` (`403 members-confined` / `project-root-forbidden`), persisted in `workspace_constraints` (`source: "members" \| "model"`, preserving `source: "create"`), and materialized as `plurnk:///members/<percent-encoded-glob>.md`. Directory arguments canonicalize `.` $\to$ `**` and `<dir>` $\to$ `<dir>/**` across `discover`, `add`, `enable`, `disable`, and `remove`; adding `<dir>/**` coalesces redundant single-file `model-proposal` workspace rules inside `<dir>/`, and removing `<dir>` or `<dir>/**` purges all workspace rules and `source: "create"` records under `<dir>/`. Outside-root repository-root globs (`../<repo>/**`), nested repository / submodule root globs (`<dir>/**`, #1400), and `**` on a non-auto-enrolled Git root resolve tracked files via `git ls-files` and respect `.gitignore` on broad directory scans while explicitly targeted subdirectories scan disk (#1722). |

### §packet-inject System policy and members status

| Surface | Contract |
| --- | --- |
| Card read per wake | `plurnk-contracts/plurnk.md` and required teaching sources ({§teaching-corpus}) are read from disk at every loop start, wake, and reconciliation so edits take effect immediately without restarting the daemon; after the first successful read in-process, a transient `ENOENT` (such as a concurrent rebuild) serves the last read text, while initial absence and non-`ENOENT` errors fail fast (#1442). |
| System policy & `AGENTS.md` | `PLURNK_SERVICE_POLICY` (or when unset `$XDG_CONFIG_HOME/agents/AGENTS.md`, `~/.agents/AGENTS.md`, and `$XDG_CONFIG_HOME/plurnk/AGENTS.md`) materializes at `plurnk:///AGENTS.md`, and global `AGENTS.local.md` files (`$XDG_CONFIG_HOME/agents/AGENTS.local.md`, `~/.agents/AGENTS.local.md`, `$XDG_CONFIG_HOME/plurnk/AGENTS.local.md`) materialize at `plurnk:///AGENTS.local.md`; both concatenate with workspace root `AGENTS.md`, workspace root `AGENTS.local.md`, and `session://<session>/AGENTS.md` into the `system-policy` packet section on every turn ({§packet-assembly}, #1392). |
| `## Members` | On every rooted workspace admitted by `PLURNK_SERVICE_PROJECT_ROOT_BASE` (omitted when `project_root = null` or `none`), renders a bounded $O(1)$ JSON summary (`members`, `rules`, `autoAdd`, non-recursive `rootNonMembers: { files, dirs }` excluding `.git` and `.gitignore`d root entries, and `git` counts or `null` from one `git status --porcelain=v2 -z` snapshot per turn) under `## Members`, and stamps two-character `XY` status flags onto `source=file` resource rows (#1722). |

---

## §matcher-dispatch Matcher selection and text regions

```mermaid
flowchart LR
  Op["READ / FIND / EDIT / COPY / MOVE / KILL with pattern"] --> Kind{"Pattern dialect"}
  Kind -->|"/regex/, glob, $.jsonpath, //xpath"| Mime["@plurnk/plurnk-mimetypes -> @plurnk/plurnk-schemes/Matcher -> Core Matcher.matchCandidates"]
  Kind -->|"~full-text (FTS5 BM25) / &symbol, &<symbol, &>symbol"| Idx["Workspace search/graph index (settles derivations once)"]
  Mime --> Out["200 MatchEvidence[] | 204 empty | 203 raw-text fallback | 400 malformed | 415 unsupported"]
  Idx --> OutIdx["200 MatchEvidence[] | 204 empty | 503 search-index-incomplete | 422 search-unavailable"]
```

| Dialect family | Dispatch & status contract |
| --- | --- |
| Content matchers (`/regex/`, `glob`, `$.jsonpath`, `//xpath`) | Dispatched through `@plurnk/plurnk-mimetypes` $\to$ `@plurnk/plurnk-schemes/Matcher` $\to$ Core `Matcher.matchCandidates`. Returns `200` with `MatchEvidence[]`, `204` when nothing matched, `400` with bounded `diagnostic` when the pattern is malformed, `203` with `reason` when an unparseable structured source falls back to raw text, or `415` when the target mimetype does not support the dialect (omitted silently during multi-resource `FIND` if at least one candidate supports the dialect). |
| Indexed relation dialects (`~full-text`, `&symbol`, `&<symbol`, `&>symbol`) | `~full-text` queries the FTS5 BM25 index; `&symbol` (definitions), `&<symbol` (incoming references), and `&>symbol` (outgoing referenced definitions) query the symbol graph. The engine settles pending derivations once before querying and returns `503 search-index-incomplete` (retryable) if indexing is still in flight or `422 search-unavailable` when the target is excluded or derivation failed. |
| `MatchEvidence` and exact-span requirement | Each match carries `{ channel?, locator?, region?, enclosingRegion? }` using 4-coordinate `TextRegion` (`"startLine,startColumn,endLine,endColumn"`). Mutations and scoped transfers (`EDIT`, `COPY`, `MOVE`, scoped `KILL`) require an exact `region` and fail `422 pattern-source-unlocated` on locator-only or enclosing-only matches. |

### §zero-width-column-one-insert Text scopes, pattern composition, and rendering

| Mechanism | Contract |
| --- | --- |
| Scope forms | `"N"` (single line), `"N,M"` (inclusive line span), `"SL,SC,EL,EC"` (1-based line/column span), `"0"` (prepend before line 1), `"-1"` (append after final line), and `"1,-1"` (entire textual body). |
| 3-coordinate normalization | A 3-coordinate scope `"startLine,startColumn,endLine"` normalizes on admission to `"startLine,startColumn,endLine,endCol"` (through the end of `endLine`). |
| Zero-width column-1 insert (`wholeLineBody`) | An authored zero-width column-1 `EDIT` scope (`"L,1,L,1"`, `"@hash,1,@hash,1"`, or `L = finalLine + 1` immediately after a trailing newline) sets `wholeLineBody`: a non-empty replacement body without explicit `\r` normalizes `\n` to a uniform non-`\n` target separator (`\r\n` or `\r`, matching whole-line `"N"`/`"N,M"`/`"0"`/`"-1"` replacements, {§slicer-text-algebra}) and automatically receives a trailing separator when absent so it inserts as whole lines before line `L`. Zero-width scopes at columns `> 1` and pattern-generated regions insert byte-exact without appending a newline. |
| Line-navigable prefix rendering | Textual bodies with a `startLine` render `@hash N:` prefixes (space-padded before `N`) when `lineAnchors` or model-writable `textEditScopes` apply, result ordinals on multi-match `FIND`, and plain `N:` otherwise. |
| `text/plain` normalization | Auto-derived text mimetypes normalize `text/plain` to `text/markdown` (`PathMimetype.resolve`). |

### §op-invariants Operation invariants and scoped entry KILL

| Operation | Invariant |
| --- | --- |
| Scoped `COPY` and `MOVE` | A source `range` or `pattern` on `COPY`/`MOVE` extracts canonical source text (without rendered `@hash N:` prefixes or first-page log trims) or binary channel bytes; `MOVE` removes the selected source span or channel after transfer; destination ranges lower through `editBatch`; receipt `effects` order the destination effect before the source effect. |
| Scoped entry `KILL` | `plurnk.kill({ path, range })` or `plurnk.kill({ path, pattern })` dispatches as an empty-body `EDIT` over the same `range` or `pattern` (`204` with `matched: 0` when a pattern matches nothing; `400 kill-pattern-unsupported` when applied to a stream `KILL`). |

---

## §test-artifact-retention Testing and evidence

| Mechanism | Contract |
| --- | --- |
| Live smoke & specimen selection | `PLURNK_SERVICE_LIVE_TIMEOUT_MS` bounds each live specimen's default wall-clock execution unless the specimen declares an explicit `{ timeout }`, which both `liveTest` and `liveLoop` honor; `npm run test:live -- --specimen "<name>"` filters by specimen name and exits non-zero when zero specimens match. |
| Benchmark & test artifact layout (`PLURNK_BENCHMARKS`) | Defaults to `~/benchmarks`. Deterministic integration runs (`PLURNK_TEST_RUN` / `PLURNK_TEST_LANE`) reclaim their SQLite directories on pass and retain them on failure. Tier sweeps (`PLURNK_TIER_RUN`, `tier-<live\|demo>-<stamp>/`) retain per-session `<label>-XXXXXX/{plurnk.db,digest/,census.json}` plus run-level `census.md` and `census.json`. |
| Specimen capability gates | Specimens declare environmental prerequisites via `input:<image\|pdf\|audio\|video>`, `reasoning`, `output-budget`, `context:<tokens>`, `env:<NAME>`, `url:<URL>`, `bin:<name>`, and `checkout:<client>`. |
| Pure-DB invariant check (`ResourceState.check(db)`) | Asserts tuple uniqueness, canonical file-key fixpoint, channel orphan-freedom, closed admission set, signature coherence, same-session `message_completions` ownership, and zero idle-turn entry growth across every persisted database state. |
