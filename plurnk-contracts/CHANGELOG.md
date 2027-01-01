# @plurnk/plurnk-contracts

## 14.12.1

No changes in this release.

## 14.12.0

### Patch Changes

- Bump `@cfworker/json-schema` to `^4.6.0` and `json-schema-to-typescript` to
  `^18.4.0` (#1886).
- 36e616a: State the `plurnk` `read`/`find` mechanism on projected `<server>:///` catalog
  headers (including returned `<server>:///resources/` tool links) and unwrap
  echoed `<scheme://...>` autolinks and `<scheme://...> — <label>`
  `resource_link` receipts in `parsePath` (#1884).
- 30a59f5: Classify standard JSONC configuration files (`tsconfig.json`,
  `tsconfig.*.json`, `jsconfig*.json`, `.vscode/*.json`, `.devcontainer/*.json`,
  `.zed/*.json`, `biome.json`, `turbo.json`, `.eslintrc*`, `.prettierrc*`,
  `.babelrc*`, etc.) as `application/jsonc` and derive partial or folded textual
  `log://` excerpts under `text/plain` (#1875).
- b9ab62b: Normalize model-tier timed `plurnk.schedule` non-URI/non-glob `on` reminder
  strings to `prompt`, and normalize model-tier JSONPath `.{k1,k2}` /
  `..{k1,k2}` brace projections to RFC 9535 `['k1','k2']` unions (#1880).

## 14.11.0

### Minor Changes

- Resolve custom `openai-compatible` `/v1/models` context-window probing,
  `reasoning_content` replay, and spurious `think: true` emission (#1856); align
  OpenAI wire shapes, Ollama `/api/show` capability mapping, Anthropic/OpenAI cache
  affinity, native Claude `max` effort, and long-context tiered pricing (#1863);
  settle orphaned-pipe subprocesses after exit, skip initialization rows on
  multi-turn log curation sweeps, elide vacuous `mcp({})` stubs, and close
  model-tier RENO gaps including `ExecStatement.cwd` routing and non-`file`
  `scheme://` script promotion (#1859, #1860, #1861, #1862); project ATIF v1.7
  `tool_definitions`, subagent `FinalMetrics`, and proposal metadata (#1857);
  inherit child `proposal_policy`, support `/share --format=atif|digest-tar`, and
  fast-path zero-turn CLI inspect exits (#1858); classify `PLURNK_PROVIDERS_HOSTS*`
  as host-only and support `--posture` command aliases (#1852, #1853); align
  OpenTelemetry GenAI v1.37+ spans/histograms and `OTEL_RESOURCE_ATTRIBUTES`
  (#1864); support portable `.mcp.json`, `type: "http"`, `${env:VAR}` interpolation,
  and current MCP Registry schema (#1865); honor hierarchical ripgrep `.ignore`
  files (#1866), Vixie `@` cron macros and POSIX DOM-union-DOW semantics (#1867),
  `Vary: Accept`-keyed HTTP reads and inbound `GET /llms.txt` (#1868), ACPv2/HTTP
  Problem Details, OAuth CIMD, and SCIM v2 Group `Operations` wire hygiene (#1869),
  upstream `odin`/`yaml`/`zig` Tree-sitter WASM `2.0.1` pins (#1870), and v14 LTS
  major-restraint and upstream standards tracking (#1855).

## 14.10.0

### Minor Changes

- a89237a: Unify 5-layer `host -> service -> workspace -> persona -> session` catalog
  opt-in, outbound egress confinement, and `host.db` v2 caching across models,
  personas, MCP servers, and skills (#1840); add `PLURNK_PROVIDERS_MAX_OUTPUT_TOKENS`
  (#1838), custom `openai-compatible` DeepSeek/Z.ai compat and declared
  `PLURNK_PROVIDERS_REASONING_EFFORTS` support (#1839, #1843), `PLURNK_EXECS_LAUNCHER`
  and `sh.md` pipe-closure settlement documentation (#1841, #1842), release-stamped
  `install.sh` assets (#1844), cancelled-subtree drain and ATIF `extra.partial`
  settlement (#1845), 8 MiB search-index parsing bounds with streaming CSV
  validation and header extraction (#1847), `StorageAccounting` virtual/unreadable
  filesystem resilience with unlimited-quota per-turn fast-path (#1848),
  model-tier whole-body `note://` `edit` RENO lowering to `plurnk.note` (#1849),
  and untracked subdirectory rollups in shallow `find` with `autoAdd` surfaced on
  `read` (#1850).

## 14.9.1

No changes in this release.

## 14.9.0

### Minor Changes

- 5774e11: Export Harbor ATIF-v1.7 trajectories via `Share.atif`,
  `GET /share?format=atif`, and `plurnk-service share --format=atif` (#1830);
  fall back to bounded polling when `HostResourceCache` watch hits `EMFILE`
  (#1712); refresh `plurnk-models` catalog to `@opencode-ai/models` `0.0.180`;
  and harden host-path hygiene while retiring hosted `ci.yml` (#1832).

## 14.8.0

No changes in this release.

## 14.7.1

No changes in this release.

## 14.7.0

### Minor Changes

- Harden socket-activated (`LISTEN_FDS=1`) hibernation quiescence and native `globalThis.WebSocket` `ErrorEvent` / `401` / `503` pre-handshake handling across Core, ACP, Schedule, and `PlurnkAcpClient` (`#1818`); add `/version` and `formatVersionReport` in `@plurnk/plurnk-client-kit` and `"model"`-tier `{§reno}` runtime CLI-wrapper normalization (`node -e`, `python3 -c`, `sh -c`) in `@plurnk/plurnk-parser` (`#1821`); add `--include-live` and `--test-witness` live-tier witness linkage to `@plurnk/plurnk-spec-check` and subprocess `NODE_V8_COVERAGE` aggregation (`#1819`); and consolidate the 7 VM claims into `ARCHITECTURE.md` (`#1816`).

## 14.6.0

### Minor Changes

- 6ded04e: Support actor-attributed application event turns (`_meta.plurnk.kind: "event"`,
  `_meta.plurnk.source`, `actorSession.sendEvent`, silent `done()` settlement, and
  post-`303` `waitForReply: false` provisional `thinking` state), expose DOM-safe
  passive `/notifications` Watch helpers (`client.watch`, `client.schedule.watch`,
  `GET /notifications?cwd=`, and reachability-gated hibernation wake) on
  `PlurnkAcpClient`, and add `PERSONA.md` `title`/`metadata`, cold
  `workspace.personas.list` detail hydration, `client.personas`, and
  participant-safe `workspace.personas.profiles` (`PersonaProfile`)
  (#1812, #1813, #1814).

## 14.5.0

### Minor Changes

- 6678527: Project honest `exhausted` state across settled `"once"` and active
  `VALUE=DATE` schedules, add first-class `status` and `exhausted` filters on
  `schedule` `list`, and support opt-in `ephemeral: true` automatic retirement
  (retaining completed `VALUE=DATE` calendar obligations until end-of-day
  midnight) (#1805).

## 14.4.0

### Minor Changes

- 5108631: Add `entries:read` / `entries:write` Extended Storage capability scopes separate
  from host-disk `files:*`, reserve `<projectRoot>/.agents/**`, `.git/**`, and
  `AGENTS*.md` mutations to `acp`, support per-workspace monotonic
  `PLURNK_SERVICE_ROOTS` ceilings, wire `PLURNK_ACTORS_POLICY` through
  `ModuleSetupSeam.readWorkspaceConfigKey` with `client.actors.setPolicy`, and
  enforce fail-closed session capability confinement on `PlurnkActorSession`
  (`delegateActor: true`) (#1799, #1803).

### Patch Changes

- d67ddc6: Canonicalize named Functionality RENO reflection to `"alias"`, normalize
  `plurnk.<family>` `action` envelopes, `plurnk.schedule` one-shot `on.due` /
  temporal / `self` / title-slug forms, whitespace-padded model-tier option keys,
  and repeated or mid-pattern PCRE `(?ims)` regex modifiers, anchor model-turn
  schedule first-arming cursors to turn initiation (`initiatedAt`), ignore
  `yield_time_ms` on standalone executors, and strip vacuous `reply: false` /
  `wake: true` on model-tier `send` to explicit `message://` and `acp://` targets
  (#1804).

## 14.3.0

### Minor Changes

- c6f79ac: Project full multi-role principal capabilities (`acp`, `session`, `actor`,
  `files:*`, `schedule:*`) onto `_meta.plurnk.policy` and `workspace.list`, and
  add monotonic `Plurnk-Assume-Scope` / `assume_scope` request capability
  attenuation across HTTP, SSE, and WebSocket admissions (#1795).
- - **Multi-Role Principal Attenuation, Monotonic Disable & Scoped Session Overview:** Project multi-role principal capabilities and per-request scope attenuation (#1795), filter `session/list` and `workspace.sessions` by session capability ceiling (#1795), and enforce monotonic Functionality `disable` ceilings across `service`, `workspace`, and `session` scopes for both client actions and model tools (#1798).
  - **Settled `op.exec` Streams, `!` vs `!!` Composer Sigils & Client-Kit Parity:** Settle non-detached `op.exec` runtime execution streams in `@plurnk/plurnk-acp` via shared `@plurnk/plurnk-contracts` `resolveExecutionStreamTarget` and `summarizeExecutionChannels` helpers (fixing `/sh/sh/` prefix doubling on scheduled `plurnk.sh` steps, #1800), split passive `! <command>` vs turn-submitting `!! <command>` (`formatShellTurnPrompt`) in `@plurnk/plurnk-client-kit` (#1800), and add MCP fence/server expression parity, HTTP/persona flags, `/actors`, and `/read` & `/find` URI helpers (#1796).
  - **Non-Exclusive Schedule Gate, `/share` Streaming, PCRE Flag RENO & Standards/HTML Fixes:** Serialize snapshot-free `schedule` mutations without `#workspaceGate` turn exclusivity (#1797), release `/share` generation leases before streaming (#1794), RENO-lower leading PCRE inline flags in unslashed `find`/`read` matchers (#1784), honor HTTP `Content-Type` charsets via WHATWG `TextDecoder` (#1789), complete `jsdom` HTML-to-Markdown word-boundary handling (#1787, #1788), and update `@agentclientprotocol/sdk` (`^2.16.1`), `diff` (`^10.0.1`), `exifreader` (`^4.59.0`), `glob` (`^15.0.12`), `minimatch` (`^11.0.23`), `music-metadata` (`^13.6.5`), and `@opencode-ai/models` (`^0.0.176`) (#1790, #1793, #1795, #1800).

## 14.2.0

### Minor Changes

- Add key-name-indifferent encrypted write-only `secret?: boolean` config writes at `workspace` and `service` scopes, workspace-scoped BYOK provider credentials/aliases/endpoints, and `PLURNK_PROVIDERS_PUBLIC_ONLY` / `PLURNK_PROVIDERS_HTTPS_ONLY` outbound SSRF confinement (#716); add `workspace.files.mkdir` (`_plurnk/workspace/files/mkdir`) and `kind: "dir"` empty-folder projection across rooted and headless workspaces (#718); prevent `PlurnkActorSession` background prompt auto-reconnect after mid-flight transport disconnect (#714); wire downstream Homebrew/Arch distribution updates and zero-secret GitHub Actions verification into release finalization and CI (#708, #709, #717); and update `@plurnk/plurnk-web` (`^14.1.0`), `@opencode-ai/models` (`^0.0.174`), `glob` (`^15.0.10`), and `minimatch` (`^11.0.22`) (#706, #717, #719).

## 14.1.0

### Minor Changes

- - **Agentic Operating Environment Tenancy, SCIM 2.0 Actors & Local Operator WAG:** Add 3-role tenancy isolation (`workspace`, `actor`, `steward`), monotonic session capability-scope ceilings (`sessions_capability_scope_monotonic`, SQLite migration `042`), SCIM 2.0 actor profile claims and `mergeScimActorProfile`, causal `targetActor` gate isolation, embedded `PlurnkActorSession` / application SDK helpers, and IdP-free local operator WAG token assertions (#687, #688, #691, #695, #697, #698, #699, #700).
  - **Unified RFC 5545 / RFC 8984 Obligations, Event Triggers & Cold Outcomes:** Extend `schedule` with RFC 5545 `VALUE=DATE` / bare `DTSTART` calendar rules (`@plurnk/plurnk-schedule/rules` and `scheduleEnvDefaults`), RFC 8984 Task obligations (`review`/`done`/`fail`/`due` transitions), declarative `on` event triggers (`plurnk.*` and `mcp.*`), unified attenuated session principal authority, and cold `FunctionalityAdapter.coldOutcomes` projections preserving dormant residency state (#693, #698, #700).
  - **Workspace `/entries` CAS, Lazy SEP-2640 MCP Skills & Peer-MCP RENO:** Add conditional `ETag` / `If-Match` workspace `/entries` CAS (`workspace:///` and `session://<name>/`), `workspace/entry-changed` and cold `session/replied` Watch parity, reply media attachments, declarative `PLURNK_MCP_<alias>_SKILLS` with lazy on-demand SEP-2640 skill asset materialization, peer-MCP RENO normalization (`<server>.<verb>` and 1-tool `## Summary` parameter signature projection), `done` RENO `text` + `data` preservation, `@agentclientprotocol/sdk` `^2.16.0` (`schema-v2.0.0-beta.9` Token Usage RFD `token_usage` and `usage_update.cumulativeUsage`), and `@earendil-works/pi-ai` `1.11.0` `schema_enforcement_failed` structured-output retries (#692, #695, #696, #698, #699, #702, #703, #704).

## 14.0.0

### Major Changes

- - **Breaking — `@plurnk/plurnk-client-kit` Extraction & `13.0.0` SQLite Support Floor:** Extract DOM-safe interactive slash, schedule, and family command parsers/formatters, browser OAuth 2.1 PKCE helpers, SSE watch/notification stores, and session UI projections from `@plurnk/plurnk-contracts` into `@plurnk/plurnk-client-kit` (`#684`), and re-found the SQLite migration baseline at the `13.0.0` terminal schema (`041_baseline.sql`, schema version `41`; `13.0.0` databases open seamlessly in place while pre-`13.0.0` databases must migrate through `13.x` first, `#686`). Upgrade `@plurnk/plurnk-service`, `@plurnk/plurnk`, and `@plurnk/plurnk-web` to `14.0.0` together.
  - **Reflective Emission Normalization (RENO) & Multi-Edit Lowering:** Codify and enforce Reflective Emission Normalization across `MANIFESTO.md`, `plurnk-parser/SPEC.md`, and `audit:reno` (`#682`, `#683`), normalizing post-training multi-edit tool names (`multi_edit`, `edit_file`, `str_replace_editor`, `apply_edits`, `write_file`), top-level `edit([...])` arrays, hunk array aliases (`Edits`, `changes`, `replacements`, `hunks`, `operations`), cross-file per-item `path`s, `old_str`/`new_str`/`replace_all: true`, mutating `"N,-N"` and 3-mark truncated insert ranges, runtime discovery probes (`plurnk` `describe`/`help`/`list`/`glob`), scheme-miss URIs, and non-HTTP `headers` pagination shorthands into canonical `mcp` operations (`#680`, `#681`, `#683`).
  - **`CRLF` Line-Ending Preservation, Turn-0 `edit` Teaching & Core Organ Decomposition:** Preserve uniform `\r\n` and `\r` line separators across multi-line whole-line and zero-width column-1 edits in `Slicer`, teach canonical `1,1,1,1` insert coordinates and multi-hunk `edits: [...]` batching on the Turn-0 `edit` tool summary (`#680`), and decompose `plurnk-core/src/` into explicit domain subdirectories (`observe`, `sql`, `config`, `content`, `launch`, `teaching`, `session`, `schemes`, `packet`, `loop`, `evidence`, `server`) with boundary enforcement (`#685`).

## 13.0.0

No changes in this release.

## 12.4.0

### Minor Changes

- 9f5ddfa: Add migration `039_log_recycle_bin.sql` and a model-invisible hidden recycle bin
  for curated (`active = 0`) log history under tight storage quotas: model
  surfaces (`## Storage Quota`, `plurnk.storage status`, `storage:///`) report
  live bytes excluding exclusive recycle-bin payloads, operator surfaces report
  physical bytes plus optional exclusive `binBytes`, writes under a hard physical
  ceiling run a staged purge ladder (expired forensics + cold reproducible
  derivations → oldest-killed `active = 0` log & unreferenced `ops`/`reasoning`
  turn-source bin → aggressive sealed-stream trim → `507` only on live bytes),
  reading purged coordinates returns deterministic `410 payload-purged`, unlimited
  workstations (`quota = -1`) never purge the bin, and `FORK` and `plurnk-digest`
  preserve purged tombstones cleanly (#1713).

## 12.3.1

### Patch Changes

- Add `/theme [auto|dark|light]` (`clientOnly: "term"`) to `INTERACTIVE_COMMANDS` and replace retired `/xr/` OAuth client fixtures (`#1702`).

## 12.3.0

### Minor Changes

- Retire `PLURNK_SERVICE_MEMBERS_MODEL_SCOPE` while auto-admitting explicit non-ignored model file reads (`#1681`), remove `@plurnk/plurnk-xr` from default `optionalDependencies` (`#1688`), keep `200` `log:///` `kill` receipts active (`{"retired": N}`, omitting `targets`) and refuse Turn-1 `_plurnk` `initialization` curation with `409 initialization-not-curatable` (`#1686`, `#1687`), detect idle-child `wait` deadlocks (`409 wait-deadlock`) and enforce OTP mailbox sovereignty and bilateral `send` completion (`#1674`, `#1687`), and coerce collision-free topic keys on model-tier `note` calls (`#1681`).
- Add Stage 1 `$XDG_CONFIG_HOME/plurnk/conf.d/*.{conf,env}` drop-ins, `mcp.d/*.json` drop-ins beneath `mcp.json`, opt-in `system` vendor roots (`$XDG_CONFIG_DIRS`), and `PLURNK_SERVICE_EXEC_ENV_INCLUDE` (`#1685`), add `*_API_KEY_FILE` credential indirection, `StartedModule.reload()`, and `SIGHUP` Watch broadcasts (`#1682`), add `ServiceUsageStatus`, `service.usage.status`, and offline `plurnk-service usage` (`#1683`), add capability-checked heterogeneous route chains and failover (`#1684`), add host-only schedule recurrence and count caps (`#1678`) and workspace host-effect burst circuit breakers (`#1671`), and stop auto-vivifying uncreated workspaces on `_plurnk/action` (`404 workspace-not-found`, `#1676`).

### Patch Changes

- Eradicate `404` and state/policy recovery bloviation (`FILE_MISS_RECOVERY`), tier-match parser working forms (`mcp(...)` vs `<server>.<tool>(...)`), separate `Notice.directive` from `Notice.message`, and eliminate `title` + `detail` stuttering (`#1690`), classify deterministic provider/skill/HTTP permafails (`retryable: false`) and strip internal operator recovery mechanics and host paths from model-facing diagnostics (`#1675`), and refresh `@opencode-ai/models` (`0.0.158`), `glob` (`^15.0.2`), and `music-metadata` (`^13.1.0`) (`#1677`, `#1680`).

## 12.2.0

### Minor Changes

- 4a0b9b4: Unwrap ACP JSON-RPC `RequestError.data` (`data.problem ?? data`) in
  `Problems.fromError()`, emit causal `originMessageId` and `workspaceId` on live
  and replayed `agent_message_chunk` `_meta.plurnk` updates, and exempt passive
  `session.reference.read` lookups from resetting daemon `idleSince` (#1669).
- af9c5f0: Export browser-safe IEC storage formatters (`formatBytes`, `parseStorageSummary`,
  `formatStorageStatusReport`, `formatStorageReclaimReport`), MCP resource URI
  helpers (`buildMcpResourceUri`, `resourcePath`), and parameter-stripping MIME
  taxonomy / media suffix helpers (`classifyMimetype`, `extensionForMimetype`,
  `mimetypeForExtension`) from `@plurnk/plurnk-contracts`, export streaming
  `AF_UNIX` `createUnixSocketFetch` from `@plurnk/plurnk-contracts/port`, and
  align default `PLURNK_SCHEMES_HTTP_USER_AGENT` to
  `"Plurnk/1.0 (+https://plurnk.xyz)"` (#1670).
- fafbd4d: Expose authenticated read-only `GET /share` (`?format=sqlite|digest-tar` and
  optional `?workspaceId=<id>` / `?workspace=<name>`, rejecting `format=sqlite`
  with workspace scope) backed by worker-thread `VACUUM INTO` / digest `.tar.gz`
  streaming (`packTarGzDirectory` / `extractTarGzStream` in
  `@plurnk/plurnk-contracts/port`) with single-flight concurrency, `"http:share"`
  quiescence protection, and disconnect scratch cleanup, and confine
  `workspace.share` folder writes under `ProjectRootPolicy`, `FileCreationPolicy`,
  and `StorageAccounting` write admission (#1666).
- 859fd44: Add dial-time `createPublicLookup` DNS-rebinding protection, `HTTPS_ONLY`
  scheme guards (`PLURNK_SCHEMES_HTTP_HTTPS_ONLY`, `PLURNK_MCP_HTTPS_ONLY`),
  streaming response and WebSocket frame bounds
  (`PLURNK_SCHEMES_HTTP_MAX_RESPONSE_BYTES`, `PLURNK_MCP_MAX_RESPONSE_BYTES`),
  outbound HTTP/WS timeouts and concurrency caps
  (`PLURNK_SCHEMES_HTTP_MAX_CONCURRENT`), `PLURNK_MCP_HOSTS`, and `ConfigPolicy`
  host-confinement floors (#1668).

## 12.1.0

### Minor Changes

- 7c06ba3: Send `_plurnk/action` target routing hints on the top-level action envelope in
  `PlurnkAcpClient.action()` while stripping non-schema target keys on
  workspace/session module actions, expose client connection/handler lifecycle
  seams and optional server peer metadata on `@plurnk/plurnk-acp`, bound
  `BrowserOAuthClient` HTTP and Web Lock waits under `timeoutMs` with isolated
  caller `AbortSignal` handling, and support dotted skill names in
  `buildPromptBlocks()` (#1663).

### Patch Changes

- 8c3ed2e: Align operator and integrator documentation across `INSTALL.md` and package
  READMEs with the runtime-neutral `v11` ACP/Watch/OAuth client SDKs,
  `service.<family>` Functionality overlays, per-server encrypted MCP secrets, and
  live encrypted `plurnk-service config set <KEY>` secret storage (#1660).

## 12.0.0

### Major Changes

- be6b390: Complete pre-v11 consumer integration capabilities: passive cold-wake linger
  (`PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC`), discrete `service/hibernating` Watch
  notifications, Unix domain socket listening (`PLURNK_SOCKET`, `--socket`,
  `AF_UNIX` `LISTEN_FDS=1`, and `EX_TEMPFAIL` `75` on `EADDRINUSE`), service-tier
  provider credential scope isolation, shared contract and MCP URI helpers, ACP
  media attachment filename/extension preservation, causal `originMessageId`
  propagation across replies and gates, durable `session.reference.*` ACP actions
  with `workspaceId` on `session/replied`, and `?passive=1` `service.storage.status`
  quiescence exemption (#1636, #1637, #1639, #1640, #1641, #1642, #1643, #1644, #1645).
- 17b3518: Add producer-owned Passive Streams (`stream.append`, `stream.close`, continuous
  MCP resource watches, and coalesced `{§env-delta}` updates), retire the static
  SQLite content length ceiling, and replace single-cell stream buffers with
  line-segmented SQLite forever streams (`entry_channel_segments`) with FIFO head
  rotation (#1634).

### Minor Changes

- bca4b01: Add non-obligating passive (`reply: false`) and active cast (`reply: false,
  wake: true`) message delivery across `plurnk.send`, `ApplicationPort.runLoop`,
  and ACP `session/prompt` (`_meta.plurnk`) (#1615).
- ea75954: Ship runtime-neutral `NotificationsClient` (`parseSseByteStream`, `buildNotificationsUrl`,
  live `WatchState` reduction, `Last-Event-ID` replay, `401` refresh, and `?passive=1`
  `service/hibernating` pause/wake) in `@plurnk/plurnk-contracts` and `PlurnkAcpClient`
  (`PermissionGateController`, `ElicitationGateController`, Streamable HTTP + WebSocket
  `?passive=1` transports, typed `_plurnk/action` calls, `ensureSession`, and reconnect
  `_plurnk_cursor` delta replay) in `@plurnk/plurnk-acp/client` (#1638).

## 11.0.1

### Patch Changes

- Bump `@cfworker/json-schema` to `^4.1.7` (#1606).
- Relax `Notice.directive` from the `YOU MUST` / `YOU SHOULD` prefix regex to any non-blank string so runtime advisories stay calm and factual while preserving the session operating card's singular `YOU MUST` directive, mark `SkillDefinition.commit` `readOnly`, and state on `plurnk.md` that `log:///` `kill` calls and the calls whose log entries they retire are hidden from tool-call history (#1611).

## 11.0.0

### Major Changes

- 3d53337: Add the in-service `service` tier across the configuration and Functionality
  cascades (#1581):
  
  - Establish one two-stage monotonic cascade (`host → service → workspace →
    session → turn`), keeping bind-time, host-confinement, and family-managed
    keys strictly host-only while narrowing ceilings monotonically and emitting
    loud `configuration_service_shadow` notices + `ConfigEntry.shadows` when
    service overrides shadow explicit host values.
  - Add the dedicated client-only `config` plane (`service.config.{list,set,unset}`,
    `workspace.config.{list,set,unset}`) gated by the fail-safe
    `PLURNK_SERVICE_CLIENT_CONFIG` allowlist (advertised on
    `ApplicationDaemonPolicy.config`), isolating secrets exclusively in encrypted
    `$XDG_STATE_HOME/plurnk/config-secrets.enc` (`0600` AES-256-GCM + HKDF)
    outside SQLite and `share`, plus `plurnk-service config {set,unset}` with
    stdin secret support and `SIGHUP` live reload.
  - Retire `workspace.create({ settings })` and `_meta.plurnk.settings` in favor
    of canonical `{ config?, client? }` backed by `workspace_config` (migration
    `031` migrates existing `workspaces.settings` knobs in place and renames
    persisted `"service"` Functionality origins to `"host"`).
  - Rename the read-only external Functionality origin from `"service"` to
    `"host"` (`409 alias-host-owned`), and uniformly project client-only
    `service.<family>.*` actions (`mcp`, `skills`, `personas`, `env`) plus
    daemon-wide `service.mcp.oauth.{begin,complete}` with shared encrypted grants
    and client confinement on `service`-origin definitions.
- Establish the homomorphic `GET /notifications` Watch plane and unified
  `ApplicationSessionOverview` (#1601, #1602):
  - Move heavyweight `log/entry` (`LogEntryWire`) payloads off
    `DAEMON_NOTIFICATION_EVENTS` onto in-process `APPLICATION_RUNTIME_STREAM_EVENTS`,
    add bounded `opening` and `session` (`ApplicationOverviewSession`) on
    `loop/started` plus compact `session/replied` transitions, unify
    `notifications/snapshot` and `notifications/resync` inside
    `DaemonNotificationEnvelope.json`, enrich `ApplicationSessionOverview` with
    `parentName`, `parentOrigin`, `opening`, `proposals`, and `interactions`,
    export `isActiveLoopLifecycle` and the pure `WatchStore` reducer
    (`createWatchState`, `hydrateWatchState`, `reduceWatchNotification`,
    `projectWatchOverview`) retaining active (`running`, `parked`, `queued`) and
    gated sessions past `limit` while materializing woken omitted sessions inline,
    and retire the dead `notifications` map from `AcpDiscovery.json`.

### Minor Changes

- eb0293a: Advertise per-family Functionality scopes (`policy.familyScopes`), retire
  `service.schedule.*` and `service.members.*` as workspace-only families, add
  `models.providers` and `config/changed` discrete notifications for live
  provider onboarding, and isolate MCP `${NAME}` expansion from daemon provider
  credentials and `PLURNK_*` secrets (#1588).
- 12055f7: Separate exterior actor durable identity (`id` / OIDC `sub`) from human
  presentation (`handle`, optional `name`) across OIDC claim extraction,
  `_meta.plurnk.actor` and client `plurnk.send`, `message://<session>/<handle>_<seq>`
  key allocation, model packet rows (`## Log` and `## Open Work`), `LogEntryWire`
  `repliedToActors`, and symmetric `actorProfile` / `actorProfiles` metadata on
  ACP incoming and reply `session/update` events (#1586, #1600).
- 9319f97: Add per-server encrypted MCP secret storage
  (`{service,workspace}.mcp.secrets.{list,set,unset}`) with
  `workspace > service > env` precedence, live connection refresh, diagnostic
  redaction, and client-ownership protection against model mutations (#1590).
- 1f24586: Reset session reasoning effort to the target route's configured default on
  model switches without an explicit effort, decouple child-model effort from the
  parent session's effort, and expose catalog `cost` metadata alongside
  `minInputPer1M`, `maxInputPer1M`, and `sort` (`selector`, `cost-asc`,
  `cost-desc`, `context-desc`) filtering on `models.list` (#1587).

## 10.1.0

### Minor Changes

- da974aa: Add `PLURNK_AUTH_DELEGATES` and `canDelegateActor` bearer claim support so
  authenticated bridges can attribute non-default exterior `_meta.plurnk.actor`
  speakers while keeping ordinary users pinned to their JWT `sub` (#1566).
- f4c6ae9: Enforce operator MCP workspace transport allowlist, public-URL SSRF guard for
  workspace MCP and direct HTTP/WS transports, and publish MCP policy via ACP
  (#1564).
- 8032dbd: Enforce unified physical `realpath` containment for local project-scoped skill
  and persona sources (`path-containment.ts` in `@plurnk/plurnk-meta`), and
  advertise registered Functionality `families` in `daemonPolicy()` (#1567, #1569).
- 11b9e32: Add operator-enforced project-root and membership confinement
  (`PLURNK_SERVICE_PROJECT_ROOT_BASE`, `ApplicationDaemonPolicy`, and ACP
  `initialize` `_meta.plurnk.policy`) (#1563).
- 4563cf3: Add operator confinement controls (`PLURNK_SKILLS_WORKSPACE_SOURCES`,
  `PLURNK_SKILLS_PUBLIC_ONLY`) and project-root symlink containment for Agent
  Skills, publishing skills policy via `daemonPolicy()` and ACP (#1565).

## 10.0.0

### Major Changes

- b7af995: Unify collection browsing, search, and pagination across Functionality families
  (`{§client-collection-browsing}`, `#1560`):
  
  - `@plurnk/plurnk-contracts`: Add `FunctionalityListQuery` (`query`, `state`,
    `origin`, `offset`, `limit`), bounded `offset`/`total`/`nextOffset` on
    `FunctionalityListResult`, `cursor`/`limit` on `FunctionalityDiscoverQuery`,
    `total`/`nextCursor` on `FunctionalityDiscoverResult`, structured `detail` on
    `FunctionalityCandidate`, and shared list/discover command parsing,
    pagination footers, and interactive completion flags.
  - `@plurnk/plurnk-modules`: Add `FunctionalityDiscovery.required` and allow
    `FunctionalityAdapter.discover` to return a `FunctionalityDiscoverPage`.
  - `@plurnk/plurnk-service`: Filter and paginate `list` across workspace and
    session families, paginate local discovery arrays via `offset:<N>` cursors,
    and emit structured preview `detail` from `members.discover`.
  - `@plurnk/plurnk-mcp`: Support empty-query MCP Registry browsing
    (`emptyListsAll: true`) and upstream `nextCursor` pagination.
  - `@plurnk/plurnk-skills`: Add optional `query` filtering alongside required
    `source` discovery.
  - `@plurnk/plurnk-acp`: Type filtered/paginated `list` and `discover` actions
    and update `@agentclientprotocol/sdk` to `^2.12.0`.
- 0ec73cf: Exclude unanswered Open Messages from `## Log Curation.largest` and name
  retired `message://` coordinates in `log_curated`; return `204` with a 1-turn
  observation when `kill` targets an already-terminated `exec:///` stream; and
  retire `kill` `note` distillation, coercing model-tier `note` to `aside`
  (#1535).
- c944ab3: Place required `aside` ahead of `arguments` in the universal `mcp` wire tool (`#1561`):
  
  - `@plurnk/plurnk-contracts`: Reorder `MCP_WIRE_TOOL.parameters.properties` to
    `server`, `tool`, `aside`, `arguments`, require `aside` in
    `MCP_WIRE_TOOL.parameters.required`, and tighten `aside.description` to
    `"Terse intent note."`.
  - `@plurnk/plurnk-parser`: Always emit `{ server, tool, aside, arguments }` from
    `toMcpCall` (constructing `aside: ""` when absent), preserve model-tier RENO
    toleration for omitted or empty `aside`, and recover DSML/XML invoke-boundary
    leaks inside `outer.aside`.
  - `@plurnk/plurnk-service`: Replay structured `OperationHistory` assistant
    `toolCalls` in `{ server, tool, aside, arguments }` schema order, emitting
    `aside: ""` when none was provided.
  - `@plurnk/plurnk-meta`: Align `DIVERGENCES.md` with the updated `mcp` wire
    contract.
- fedefcf: Default the `:1066` loopback listener to zero-password access with browser
  same-origin CSRF and loopback DNS-rebinding defenses (`admitBrowserOrigin`),
  retire the in-daemon OAuth 2.1 server, password hashing, and host
  `secret`/`credentials` files, and repurpose `@plurnk/plurnk-auth` into an
  optional `jose`-backed external OIDC / OAuth 2.1 resource server
  (`PLURNK_AUTH_ISSUER`, `PLURNK_AUTH_CLIENT_ID`, `PLURNK_AUTH_AUDIENCE`,
  `PLURNK_AUTH_CALLBACK`, `PLURNK_AUTH_SCOPES`, `PLURNK_AUTH_USERS`) serving
  RFC 9728 `/.well-known/oauth-protected-resource` (#1547).
- 48c9599: Freeze v9.0 wire, `.env`, and SQLite contracts: unify approval policies onto
  `review | accept | reject` and add `_MS`/`_SEC` suffixes to duration knobs;
  move execution stream outputs onto `exec:///<runtime>/<id>`; serve computed
  `plurnk:///status.json` and `plurnk:///recent.json`, camelCase notification
  fields, `loop/started` and `loop/parked`, `session.rollback`, and `op.exec`;
  and squash SQLite migrations `001..025` into `025_baseline.sql` with in-place
  `026_exec_streams.sql` upgrade from `8.0.0` (#1533, #1538).
- d5c9190: Normalize all wire and ApplicationPort projections to camelCase (`LogEntryWire`,
  `ApplicationStream`, `ApplicationSessionProjection`, `listWorkspaces`, and
  `session.loops` `{ opening, continued, lifecycle, source }`), drop redundant
  dual wire keys on `session/list`, `workspace.create`, and `workspace.attach`,
  and rename the child-model config option, port methods, notification field, and
  SQLite v29 schema column to `child` / `childModel` / `child_model_route_id`
  (#1559).

### Minor Changes

- 26a53d2: Scheduler-owned inference lanesmanship, fresh pre-packet admission, timeout
  exclusion while queued, and KV-aware session burst/handoff scheduling (`#1549`):
  
  - `@plurnk/plurnk-providers`: Promoted `InferenceAdmission` to a lane scheduler
    returning `InferenceLaneLease` (`release()`, `handoff()`, `suspend()`),
    exposed `Provider.acquireLane` and `Provider.laneGate`, added alias-scopable
    `PLURNK_PROVIDERS_LANE_BURST_MS` (default `300000` ms; `-1` run-to-completion,
    `0` strict FIFO) and `PLURNK_PROVIDERS_LANE_HANDOFF_MS` (default `15000` ms),
    excluded lane-queue wait from `PLURNK_PROVIDERS_OPERATION_TIMEOUT_MS`,
    coordinated local `/v1/chat/completions/input_tokens` and `/tokenize`
    preflights with endpoint admission, and added per-model `429` cooldown pacing.
  - `@plurnk/plurnk-service`: Acquired endpoint inference lanes in `LoopDriver`
    before `LoopLifecycle` active execution timing, `WorkspaceGate`, workspace
    derivation, and packet assembly so queued subagents assemble fresh packets,
    never burn `PLURNK_SERVICE_LOOP_TIMEOUT_MS` while queued, and yield inter-turn
    handoff reservations immediately on terminal outcomes, `202` parks, HITL
    proposals/interactions, `BARE`, exec holds, or recovery backoff.
  - `@plurnk/plurnk-contracts` & `@plurnk/plurnk-acp`: Routed `engine:turn`
    `turn_queued` notices onto `runtime/telemetry` and ACP `_plurnk_telemetry`
    with live queue position, depth, active count, and lane limit.
- 380eec0: Retire `.env`-mutating `service.env.*` and `models.local` actions, scope
  `ProposalPolicy` (`mode`) to the session and single-loop `?` prompt override
  (`027_session_proposal_policy.sql`), enforce `ModelCatalogQuery` `limit <= 100`,
  and share interactive slash-command completion across clients (#1545).
- 13a6974: Unify exterior actor attribution across `SEND`, `/acp`, and `/mcp`, erase
  `plurnk-acp`'s per-subject `isNamedPrincipalPeer` wire filtering so every
  admitted ACP peer receives the full unfiltered ACP v2 stream and `openMessages`
  visibility, and rename `_meta.plurnk.voice` / `voices` to `actor` / `actors`
  (#1548).
- 994085a: Erase retired `rule: null` and raw string `run` schedule forms from
  `@plurnk/plurnk-contracts`, share canonical `ScheduledToolCall`,
  `ScheduledStepReceipt`, `ScheduleStatus`, `tokenizeSlashArgs`,
  `formatScheduleInspect`, `formatScheduleStepReceipts`, and `SCHEDULE_ADD_FLAGS`
  across contracts, schedule, and ACP, and align `/schedule` ACP slash dispatch
  with quote-preserving tokenization, `show`/`inspect`, and per-step receipts
  (#1558).
- 13b5960: Harden OAuth `requested_subject`, bounded RFC 7591 registration, and session
  logout; fix `/mcp` resource errors, binary blobs, `ProposalPolicy` checks,
  `2025-06-18` client interop, and CORS; fix `/acp` reverse-proxy origins,
  `/entry` binary streaming, and `/notifications` `resync` cursors; and thread
  `ExecStatement.env` structurally (#1532).
- 95c20d4: Move `MCP_WIRE_TOOL` to `@plurnk/plurnk-contracts`; clean up provider error
  classes, Google/Bedrock fetch and non-image media projection, and `<think>`
  preservation; bound concluded stream maps and split `Module.test.ts` in
  `plurnk-acp`; cache compiled `/mcp` tool schemas; unify `ProposalLifecycle`
  diffs on `diff`; remove 0-byte `POLICY.md` and dead table stripping; rebalance
  `SPEC.md` contracts and `plurnk-spec-check`; and split offline `deps:check`
  from `deps:drift` (#1534).

### Patch Changes

- 84800f9: Add `--import <pkg-or-path>` and `--witness <prefix-or-tag>` to
  `@plurnk/plurnk-spec-check` for cross-package specification citation and witness
  enforcement, and move parser-internal lowering and RENO tolerance specifications
  from `@plurnk/plurnk-contracts/SPEC.md` into `@plurnk/plurnk-parser/SPEC.md`
  (#1559).
- d006146: Align exterior actor admission and slash-command boundaries (`#1553`, `#1555`,
  `#1557`), expose `log.read` loop-window parameters, mark `/script`
  terminal-only, enforce `PLURNK_PROVIDERS_RAWBODY` as `0 | 1`, rename
  `PLURNK_META_ACCEPTANCE_TIMEOUT_MS`, and erase post-`#1550` `.items`/`.enabled`
  compatibility shims (`#1559`).
- d136818: Recover deterministic model-tier wire argument, URI, matcher, and Python slice
  near-misses while refusing ambiguous mixed positive-negative ranges (#1530).

## 9.0.0

### Major Changes

- Erase retired `AgentPlugin` and `CapabilityPolicy` surfaces across contracts,
  meta, daemon, ACP, MCP, and skills (`#1517`, `#1522`); mount scoped
  `/notifications[/<workspace>[/<session>]]` discrete event streams with
  `Last-Event-ID` replay and outbound ACP/MCP push notifications (`#1518`,
  `#1523`); introduce scoped `env://` coordinates, cascaded environment resolution,
  and the `PLURNK_ENV` execution sink (`#1519`); expand `schedule` with scripted
  actions, one-shot/`null` rules, catch-up policies, and `open`/`done`/`fail`
  settlement without workspace residency contention (`#1520`); and add durable
  session `persona` state, `work`/`fork` persona/model/effort options, and scoped
  `/learn` coordinates (`#1521`).

### Patch Changes

- Retire `200` `log:///` `kill` curations, `204`/`304` mutation no-ops, and
  stateless `>= 400` refusals from `active_log_entries` after their one-turn
  `## Notices` projection (`#1525`); treat `413` context-fit budget receipts as
  recoverable soft failures on `StrikeRail` (`404, 409, 413, 416, 425, 501`),
  narrow already-scoped `413` `read`/`find` recovery hints to `kill first.`, and
  widen model-tier near-miss recovery for fallback `id`/`session`/`stream` targets,
  literal `old`/`new` replacements, `done`/`fail` `note` bodies, `#<channel>`
  `range` values, and XML/tag invoke-boundary leaks (`#1527`); omit client-chosen
  `id_slot` pins and normalize root-path `llama-server` URLs (`#1524`); and update
  `@agentclientprotocol/sdk` (`2.8.0`), `rrule-temporal`, `music-metadata`
  (`12.7.0`), and the bundled `@opencode-ai/models` (`0.0.140`) catalog (`#1516`,
  `#1526`, `#1528`).

## 8.0.0

### Major Changes

- d0e6618: Adopt the universal structured `mcp` wire tool
  (`{ server, tool, arguments, aside? }`) across all model emissions, lower
  assistant prose into leading `note` operations, coerce unambiguous model-tier
  parameter, query, and nested-call near-misses with canonical `ops://` replay and
  working-form `mcp` recovery hints, preserve provider `thoughtSignature` and
  thinking blocks across replayed turns, coalesce trailing user parts into Google
  Gemini `functionResponse` turns, attach enclosing `find` locators and open-stream
  causal `aside`/`openedAt` projections, tolerate explicit enumerated multi-target
  message replies without silent erasure, and consolidate `skill://plurnk/`
  orientation chapters (`#1479`–`#1515`).

### Minor Changes

- 2be0585: Scope `## Log Curation` (`tokens`, `budget`, `percent`) and client
  `curationWeight` / `curationBudget` gauges to curatable log room by
  subtracting the non-curatable packet floor (`#1476`), route stateless `>= 400`
  refusals, `204`/`304` mutation no-ops, and `budget_exceeded` /
  `continued_without_note` advisories through transient one-turn `## Notices`
  (`loop_notices` and `notice_log_cursor`), surface provider
  generation/response-contract strikes and `max-commands-exceeded` rail rows
  cleanly to ACP clients (`#1478`), and update the bundled model catalog
  (`#1477`).

## 7.5.0

### Minor Changes

- 9cc7191: Settle ended loop mailboxes atomically in SQLite with nullable `response_id`
  `'DOWN'` `499` completions across all sender schemes, re-queue unreceived
  follow-ups onto recovery loops, enforce open-loop and terminal-completion
  baseline guards, and expose `ApplicationPort.readOpenMessages` as the single
  open-message authority (#1467).

### Patch Changes

- 36830a8: Fold unique reference cues into `mcp:///plurnk/skills.json` and
  `skill://plurnk/pattern.md`, retire `skill://plurnk/recipes.md`, trim inline
  `pattern.md` summary examples and `SKILL.md` duplicate subtree prose, omit the
  initial project-root `find` aside, clarify turn-end `plurnk.wait` batching in
  `skill://plurnk/delegation.md`, and anchor `ONLY` batch submission, Open Work
  settlement (`plurnk.wait`) and delivery (`plurnk.done`), and `note` conclusions
  on `plurnk.md` (#1473).
- 2bb831e: Preserve ECMAScript `\|` literal-pipe semantics in regex matchers, coerce
  single-line `/` code literals on `plurnk.edit` under RENO, reject unanchored
  empty-matching regex patterns on `plurnk.edit` with `422 pattern-empty-match`,
  make `Slicer.lineMarkerEditBatch` and `editReceipt` linear-time with `[first,
  last]` boundary compaction across synchronous and proposed edits, strip
  internal `attrs` from serialized `rx` payloads, and guard entry/file/log payload
  sizes against SQLite's 100 MiB content ceiling (#1474).
- 594047d: Drop `"unfenced"` from the session card and emission directives, pair inline
  heredocs before matching outer Markdown fences, unwrap fenced JSON/XML/Pythonic
  and language-tagged Code Mode tool calls under RENO while preserving prose
  fences, recover unprefixed core/runtime verbs and `bash`/`shell`/`python`/`py`
  aliases, and promote `description`/`explanation`/`comment` options to `aside` in
  model-turn parsing (#1472).

## 7.4.0

### Minor Changes

- Canonicalize `await`-free Heredoc Code Mode (`<service>.<tool>({ ... })` with `<<<EOF`) across parser, serializer, teaching (`~85`-token `plurnk.md`), and contracts, unify operation payloads on `{ text }` while retiring the `plurnk.todo` operation, stream `metadata` and `lifetime` fields, and synthetic `"reasoning"` log entries, remove `PLURNK_SERVICE_PROMPT_PREVIEW` and `PLURNK_SERVICE_LOG_BUDGET_SUMMARY`, add OAuth 2.1 `requested_subject` token exchange and principal-scoped ACP v2 live streams, emit ACP v2 `_plurnk_telemetry`, windowed session resume, multi-select `question` options, and paginated `log.list` / `log.read` (`openOnly`, `sender`, `recipient`, `offset`), extract EXIF headers in `@plurnk/plurnk-mimetypes-image`, and lower the packet token floor to `~2,948` (#1412 #1419 #1420 #1421 #1422 #1423 #1424 #1425 #1426 #1427 #1428 #1429 #1430 #1431 #1432 #1433 #1434 #1435 #1436 #1437 #1438 #1439 #1441 #1459 #1463 #1464).

  ### Operator Migration Guide (5.x to 6.0.0)

  - **Upgrade client and daemon together:** Upgrade `@plurnk/plurnk` and `@plurnk/plurnk-service` to `6.0.0`.
  - **SQLite Schema Migrations (`015`–`018`, `{§db-migrations}`):** Chapters `015_session_message_keys.sql` (`session_messages` composite foreign keys and cascade deletes), `016_drop_unused_columns.sql` (retiring unused `streams.metadata`, `streams.lifetime`, `sessions.CompactionSummary`, `sessions.CompactionThroughLoop`, and `turns.parse_advisory` columns), `017_pending_derivation_indexes.sql` (partial indexes for incremental `SearchIndex.maintain`), and `018_content_dedup_payloads.sql` (interning `turn_sources` and `log_entries` payloads into `contents`) run automatically in place on any database at or above the `5.0.0` support floor (`user_version >= 11`).
  - **Removed Configuration Knobs (`{§configuration-panel}`):** `PLURNK_SERVICE_PROMPT_PREVIEW` and `PLURNK_SERVICE_LOG_BUDGET_SUMMARY` are retired; remove them from `.env` files if present.
  - **Model-Facing Heredoc Syntax (`{§code-grammar}`):** Canonical Code Mode emits `await`-free `<service>.<tool>({ ... })` calls with `<<<EOF` heredoc delimiters for multiline values, and `note`, `send`, `work`, `fork`, `done`, `fail`, and `kill` carry their body in `text`.

## 7.3.0

### Minor Changes

- Replace the fenced heading grammar with exclusive unwrapped Code Mode
  (`await plurnk.<op>(args);` and `await <server>.<tool>(args);`), unify the 15
  core VM operations, REPL executors (`sh`, `js`, `python3`), 6 Functionality
  families (`env`, `mcp`, `members`, `personas`, `schedule`, `skills`), and
  `question` under the `plurnk` MCP runtime (`mcp:///plurnk.md`,
  `mcp:///plurnk/*.json`), lowercase operation tokens across contracts, parser,
  engine, SQLite (`014_lowercase_ops.sql`), ACPv2, and digest, consolidate Plurnk
  Harness reference chapters under `skill://plurnk/*.md` and `mcp:///*.md` Turn-0
  orientation with a single closing `todo` (`~3,097` wire token floor), and
  delegate OpenAI-compatible `compat` and stream normalization to
  `@mariozechner/pi-ai` with an in-flight runaway stream output allowance guard
  (#1403 #1404 #1405 #1406 #1407 #1408 #1409 #1410 #1411 #1413 #1414 #1415 #1416 #1417 #1418).

## 7.2.1

### Patch Changes

- 8798220: Handle `/mcp oauth <alias> [callback-url]` in `parseFamilyCommand` and
  `executeSlashCommand` via `workspace.mcp.oauth.begin` and
  `workspace.mcp.oauth.complete` (#1402).

## 7.2.0

### Minor Changes

- 4c9309c: Introduce `DONE`, `FAIL`, and `TODO` operations, retire `SEND [200]` /
  `SEND [499]` and reasoning scraping, deliver `AGENTS(.local).md` in the
  `system-policy` packet section, project sandbox tarballs, teach native `EDIT`
  skill authoring, unify `PluginSources` module candidates, record the OAuth
  credential-authority DGR, delegate provider sampling and tool-call suppression
  directly to `@mariozechner/pi-ai`, and align ACP v2 session projection, wildcard
  Host origins, loop epoch timestamps, cancelled inbox replay, `workspace.archive`,
  `workspace.list` `includeArchived`, `session/archive`, `session/unarchive`,
  `session/delete`, `session/status`, `session/set_title`, `tool_call/cancel`,
  `terminal/cancel`, `auth/status`, `auth/status_update`, `auth/logout`,
  `PlanFile`, `SubagentUpdate`, entry URLs on live reasoning and inbox items,
  active alias effort projection on fresh sessions, structured reasoning and
  operation metadata, scoped `session/list` overview projection with live
  `_plurnk/overview` notifications, immediate SSE open flush, and
  `workspace/renamed` updates
  (#1305 #1380 #1384 #1385 #1386 #1387 #1388 #1389 #1390 #1391 #1392 #1393 #1394 #1395 #1396 #1398 #1399).

## 7.1.0

### Minor Changes

- - Add the `personas` Functionality family (`persona://<name>/PERSONA.md`, `plurnk:///personas/personas.md`, `plurnk_personas`, and `workspace.personas.*` ACP actions) with `EDIT` and `KILL` support on `persona://` and `--persona` in `orientation` (`#1371`).
  - Export the closed `LOG_ENTRY_KINDS` union and `isLogEntryKind` guard from `@plurnk/plurnk-contracts`, simplify `logEntry.sql` and `TurnSources.sql` to direct column projections, and omit the redundant `NOTE` packet row object when the note emission is already materialized in the packet (`#1372`, `#1373`, `#1374`, `#1376`, `#1377`).
  - Reconcile ACP stream, `WAIT`, descendant replay, history-ceiling, and passive `session/resume` contracts and specifications (`#1375`, `#1378`, `#1379`).
  - Verify route-dependent provider credentials (`plurnk-service config verify`), scope the packaged systemd unit to `--user`, and erase retired GBNF and grammar-rail support (`#1363`, `#1364`, `#1365`, `#1366`, `#1367`, `#1369`, `#1370`).

## 7.0.3

### Patch Changes

- Unify ACP proposal and execution `toolCallId` on canonical `L/T/S` coordinates (`#1358`), enforce watched protocol dependency ledger and ACP v2 surface checks (`#1359`), and preserve `configId: "model"` with ready catalog selectors and workspace configuration notices on zero-alias installs (`#1360`).

## 7.0.2

### Patch Changes

- Emit ACP `WAIT` and `WORK`/`FORK` completion events, order streamed `output_rx` chunks after `tool_call`, scope `notice/event` to its owning session, project session-wide aggregate spend and parked loop state (`#1356`), replace compound `PLURNK_PROVIDERS_COST` with scalar `PLURNK_PROVIDERS_COST_<CATEGORY>` knobs, wire cost estimation into `compatibleProvider`, restore OpenAI-compatible streaming usage and normalize `llama-server` `timings` and `reasoning_content` chunk counts, and clarify curation phrasing on `plurnk.md` (`#1357`).

## 7.0.1

### Patch Changes

- Pass `--ignore-scripts` in global install documentation and `service.update` upgrade commands (#1331).

## 7.0.0

### Major Changes

- 39a8617: Delegate model catalog discovery and provider streaming directly to
  `@earendil-works/pi-ai` (`#1286`, `#1305`), restrict `service.update` to model
  catalog refresh (`#1285`), allow trusted third-party
  `@plurnk/plurnk-mimetypes-*` packages to override built-in floor handlers
  (`#1306`), keep ACP streams alive with `heartbeatMs` and restore
  disconnect/gate-transfer integration coverage (`#1307`, `#1308`), unify
  `ApplicationPort` and domain modules (`#1287`–`#1304`, `#1312`), enforce
  heading-only `§tag` declarations and dual witnesses in `plurnk-spec-check`
  (`#1283`, `#1309`, `#1311`), and complete ACP v2, MCP v2 Open Work, SEP-2640
  Skills over MCP, and multi-tier customization parity (`#654`, `#1332`–`#1351`).
  
  ### Operator Migration Guide (4.x to 5.0.0)
  
  - **SQLite Schema Baseline ({§db-migrations}):** 34 incremental chapters
    (`user_version = 34` in `v4.3.3`) are folded into an 11-chapter baseline
    (`001`–`011`, `user_version = 11`) with a support-floor guard. Point
    `PLURNK_SERVICE_DB_PATH` at a new file or move the pre-5.0 database and its
    `-wal` and `-shm` sidecars aside once every daemon holding it has stopped.
  - **Session & Workspace Addressing ({§session-scheme}):** `worker://<name>` is
    renamed to `session://<name>`, `workspace:///` holds shared workspace scratch
    entries, and `plurnk:///` and `mcp:///` serve generated daemon, tool, and MCP
    server reference documents. Update references from `worker://` to `session://`
    and `_plurnk/...` to `plurnk:///...` or `mcp:///...`.
  - **Client & External Protocols ({§acp-daemon-client}):** A2A (`plurnk-a2a`) and
    AG-UI (`plurnk-agui`) are retired in favor of ACP v2 (`/acp` via
    `@plurnk/plurnk-acp`) and OAuth 2.1 (`@plurnk/plurnk-auth`). Upgrade
    `@plurnk/plurnk` to `5.0.0`.
  - **Built-in Executors ({§executor-role}) & Family Tools ({§functionality-model-projection}):**
    `@plurnk/plurnk-execs-jq` and `@plurnk/plurnk-execs-sqlite` are retired, the
    `node` runtime tag is renamed to `js` (`js:///`, `PLURNK_EXECS_JS*`), and the
    multiplexed `plurnk` tool is split into per-family runtimes (`plurnk_env`,
    `plurnk_mcp`, `plurnk_skills`, `plurnk_schedule`, `plurnk_members`, and
    `plurnk_question (ask)`) with flat `add`/`replace` payloads and underscore-bearing
    `RUNTIME_TAG` / `SERVER_NAME` support.
  - **Operation Metadata Matchers:** `[pattern]`, `[env]`, `[cwd]`, and `[args]`
    metadata fields on operations are removed (`#1255`, `#1258`, `#1259`,
    `#1260`). Use the header `pattern` slot, `plurnk_env`, and in-body command
    arguments.
  - **Catalog Refresh (`service.update`):** Narrowed to refreshing the Models.dev
    and `@opencode-ai/models` catalog (`#1285`). Upgrade `@plurnk/*` packages via
    your package manager.
  - **Customization & Environment Cascade:** Adds `$XDG_CONFIG_HOME/agents` and
    `~/.agents` global roots, `AGENTS.md` + `AGENTS.local.md` across
    global/root/subtrees, `session://<session>/AGENTS.md` role seeding,
    `persona://` (`--persona` / `/persona` / `PLURNK_PERSONAS*`), and
    `$XDG_CONFIG_HOME/plurnk/.env.local`.

## 6.0.1

### Patch Changes

- Unify the AG-UI principal under `PLURNK_AUTH=0` onto `operator` so toggling authentication never splits worker ownership, project proposed tool calls (`gateCall`) live to all worker Runs observing the worker, and refine `plurnk.md` `COPY`/`MOVE` operand teaching and anchor examples (#1229, #0).

## 6.0.0

### Major Changes

- d679cc5: A client entry read acquires an address as exact READ does, from its worker's
  perspective: `log:///`, `reasoning://`, `ops://` and `note://` read as the
  representations core computes, with `entryId` null, and a message core
  retains reads at the address that minted it. Only core's own acquisition runs:
  another scheme's entry reads as stored, never prepared, so a client read never
  fetches ({§client-entry-address}). A channel name may be empty, a log row's
  unnamed default ({§entry-read-result}).
- c3922c2: A loop stopped without failing (499) has the lifecycle `cancelled`, in the
  status gauge, the worker directory, `status.descendants` and the inbox; any
  other status of 400 or more stays `failed`. `LoopLifecycle` gains the word
  ({§loop-lifecycle-vocabulary}).

### Minor Changes

- cfa2be9: An address at the daemon has one HTTP form:
  `GET /agui/<workspace>/<worker>/entry?target=<address>` answers the channel
  the address selects, read from that worker's perspective through
  `ApplicationPort.readEntryChannel` ({§acp-entry-route},
  {§methods-entry-channel-read}). A result's body, a turn's reasoning and a
  message's words travel by reference at it. A log row names its worker,
  `worker_name` beside `worker_id` ({§methods-log-entry-wire}).
- 558c0db: `FunctionalityAdapter` gains `Definition` and `Snapshot` type parameters, and
  `FunctionalityPreparation`, `FunctionalityPrepared`, `FunctionalityAdmission`,
  `FunctionalityServiceDefinition`, `FunctionalityPreparedDefinition` and
  `FunctionalityDefinitionSource` carry them; each defaults to the previous type.
  `registerFunctionalityAdapter` infers both from the adapter it registers.
- 0cee49c: Workspaces and workers hide and show by a durable mark ({§place-hiding}):
  `setWorkspaceHidden`, `setWorkerHidden` ({§methods-workspace-hide},
  {§methods-session-hide}). A worker's hide covers its subtree as one group;
  `409 live-work` while anything covered is live; a live loop shows its group
  and workspace. `listWorkspaces` and `listWorkers` take `hidden` and carry
  `hidden_at`; the overview omits hidden places; `workspace/hidden`,
  `worker/hidden`. AG-UI: `workspace.hidden.set`, `worker.hidden.set`;
  `workspace.list` and `workspace.workers` take `includeHidden`
  ({§acp-place-hiding}). Migration 33.
- 878d630: The package root exports the value guards `isRecord`, `isSafeInteger` and
  `errnoCode`
  ({§wire-entrypoint}); `Validator`'s asserts take `unknown` and return the wire
  type their schema proves; `Validator.assertPlurnkStatement` joins them.
  `isPlurnkOp` tests membership in the operation alphabet beside `PLURNK_OPS`.
- dd52a9b: `loop/packet`, `loop/terminated` and the `loop_status` notice carry `loopSeq`,
  the loop's number among its worker's loops, beside `loopId`
  ({§notifications-loop-packet}, {§notifications-loop-terminated},
  {§loop-status-notice}). The AG-UI status gauge carries it as `status.loopSeq`,
  replaced in every delta that replaces `loopId` ({§acp-status-loop-number}); the
  conformance kit's gauge carries it.
- 50fbe81: An interactive `McpOAuth` definition may name the `issuer` its sign-in binds
  to, where discovery starts, and `authorizationParams` added to the
  authorization request, such as `access_type=offline` ({§mcp-oauth},
  {§oauth-issuer}). `oauth.begin` for an alias awaiting a sign-in after a refused
  request starts the authorization on a connection its server never challenges
  ({§oauth-begin-unchallenged}).
- 4e4cb32: AG-UI: an accepted message is discoverable before its arrival (#1166).
  `status.inbox` lists the accepted messages the bound Worker has not yet
  observed; the snapshot carries the ones a client on the thread sent, with
  `metadata.plurnk.published` false, and their arrival folds onto them; a
  message Run admits its message before it presents anything, and no Run echoes
  its input into a snapshot. Contracts and the service gain `readInbox`.
- 39f234e: A Run may negotiate its reasoning by link with
  `forwardedProps.plurnk.reasoning: "link"`: each reasoning message holds no
  text and names its turn's `reasoning://<worker>/L/T` address in its HTTP form,
  the live text arrives as `CUSTOM plurnk.reasoning`, and a snapshot holds each
  turn's link ({§acp-reasoning-link}). Every other Run receives reasoning as
  AG-UI defines it. No row repeats reasoning its message holds.
- de9ce8f: `status.streams` lists the streams the bound Worker holds open, each with its
  identity, lifetime, the row that opened it, and every channel's state, written
  or not, so a client attaching mid-execution finds a silent one; it is
  republished as `STATE_DELTA /plurnk/status/streams` when it changes
  ({§acp-status-streams}). `ApplicationPort.readStreams` reads it
  ({§methods-session-streams}). `stream/event`'s `contentLength` counts Unicode
  code points.
- f3cd7de: `loop/packet` carries the loop's client gauge after each model turn, and
  `ApplicationPort.workerGauge` returns the gauge the Worker's latest packet
  reported ({§notifications-loop-packet}, {§methods-session-gauge}). AG-UI moves
  the budget with every packet and its snapshots carry the latest, so a live and
  a reattached observer agree ({§acp-state-patches}).
- 4a048a8: `readWorkerOverview` reads the places of the daemon or of one workspace with their
  lifecycle, the gates they wait on and their latest finished reply, most recently
  finished first and bounded ({§methods-session-overview}, {§session-finished-reply},
  {§application-session-overview}); `excerptOf` is the one list excerpt rule
  ({§list-excerpt}). `workspace/renamed` announces a rename
  ({§notifications-workspace-renamed}). AG-UI: a Run carrying
  `forwardedProps.plurnk.overview` observes the overview as state, binding
  nothing: a snapshot on `/agui`, patches until the client leaves on
  `/agui/connect` ({§acp-overview-run}, {§acp-overview-state},
  {§acp-overview-updates}). `PLURNK_AGUI_OVERVIEW_WORKERS` bounds it and
  `PLURNK_AGUI_EXCERPT_CHARS` caps every list excerpt.

### Patch Changes

- ff99f76: A row's `metadata.plurnk.attrs` travels without the bodies it holds: a file
  write's `original`, `patched`, `patchedBytes`, `patch` and `editReceipt`, and
  a statement's `body` and `inputBody`, which the row's result and its call's
  arguments carry; a `plurnk.ambient` row and a proposal interrupt's projection
  likewise, whose review body is its `body` ({§acp-plurnk-metadata}). The AG-UI
  conformance kit's specimens follow.
- a8200fb: The card's insert-after example adds `<-1>` for inserting after the last line,
  and a TIP under the pattern table shows that patterns select source text as
  written: an attribute with its name, a JSON string with its quotes.
- 65da58e: The card's loop-continuation line is a TIP; a new TIP asks for the NOTE, FIND
  and READ operations first and deliberation on the next turn; and the anchor TIP
  calls `<@hash>` and `<@start,@end>` anchors batch-friendly.
- d2dcf47: The card's opening instruction ends at the fenced operation line.
- 25aadcf: The AG-UI conformance kit's gauge carries `status.inbox` and `status.streams`,
  as the daemon sends them (#1189).
- cc3e9cb: A row's facts travel once: `metadata.plurnk` rides its call, speech or
  arrival, and a result carries a row's facts only when another row delivered
  it; a call's own result repeats none ({§acp-plurnk-metadata}). The AG-UI
  conformance kit's specimens follow.
- f7e3b0e: The card's FIND example says its range pages results, not lines. The `sh`
  page says a receipt names the working directory, relative to the project root,
  only when the command ran elsewhere.
- 06d4a8d: `reasoning/event` carries its turn's `loopSeq` and `turnSeq`
  ({§notifications-reasoning-event}), and every reasoning message names that
  turn as `metadata.plurnk.coordinate` (`L/T`) from its first event, live, as
  its row folds onto it and in a snapshot, a subagent's included
  ({§acp-plurnk-metadata}). The AG-UI conformance kit's specimens follow.
- de4fc63: `status.descendants` replaces `status.children`: the bound Worker's whole tree
  beneath it, each worker `{ id, name, parentWorkerId, kind, lifecycle, gates }`,
  `gates` the proposals and client interactions it waits on. A Run reads it and
  `status.spend` again after another worker's lifecycle beat, when a gate is
  presented, and, while a descendant waits on one, after another worker's row or
  a stream's conclusion ({§acp-status-descendants}). The AG-UI conformance
  kit's snapshot specimen carries the tree.
- 2e5b2c1: `ApplicationPort.createWorkspace` and `AguiPlusState` drop `constraints`,
  which the daemon stopped reading when workspace membership became the Members
  functionality. A Run that creates its workspace refuses a `projectRoot` that is
  not a string or null (`project-root-invalid`) and `settings` that are neither
  a string nor an object (`settings-invalid`). A forwarded `maxTurns`, `openPaths`
  or `childSelector` of the wrong type is coded `max-turns-invalid`,
  `open-paths-invalid` or `child-selector-invalid`, a 400 where it was a 500.

## 5.0.0

### Major Changes

- f320b9b: `FunctionalityPrepared` gains a required synchronous `publish()` returning an
  undo. Candidate state goes live there, inside the coordinator's registry
  commit, with no I/O; `commit()` is post-publication settlement; `abort()`
  discards an unpublished candidate. The coordinator composes the adapter's undo
  with its own view rollback. MCP consumes a pending OAuth candidate at publish,
  so a callback replayed after publication is `404 oauth-not-pending` with no
  window (#1155).

### Minor Changes

- dc0808c: Fence pairing: a heading the author enclosed in a wider or labeled fence is the
  example it was written as, at no cost to a complete reading; only a declared
  code block discarded as text still counts with a hidden operation. A message
  whose own fence is narrower than the fences wrapping its examples now holds them
  instead of running them ({§pairing-objective}, {§balanced-fences}; #1147).

### Patch Changes

- a619ed6: The card states its NOTE rule as one command, `YOU MUST persist all new facts,
  ideas, and plans in NOTEs on every turn.`, and the reminder returns: a model
  turn that continues or parks without a NOTE in its program or from its
  reasoning is told so in the next packet by the `engine:turn` notice
  `continued_without_note` (`level: warn`, that command as its directive). A
  notice, never a failure ({§continued-without-note}).
- acffc4f: The card teaches NOTE as working memory — save all new facts, ideas and plans
  for later turns — with `fact`, `idea` and `plan` examples in place of `plan`,
  `finding`, `decision` and `next`. The initialization turn's two NOTEs follow:
  both carry the `plan` aside, and the opening plan's third step saves facts,
  ideas and plans (#1153).

## 4.1.0

### Minor Changes

- 84c0d49: Replay each turn's complete admitted content operations together, in program
  order, as one assistant message immediately before that turn's receipts,
  retaining result bodies and resolved targets without duplicating authored
  requests. Curation removes replay with its owning receipt; immutable source and
  historical packets remain intact.
  
  Preserve READ/FIND body text as an ordinary NOTE before retrieval. Patterns belong
  on the header; below-header pattern and aside recovery are removed. Replace the
  NOTE legend with ordinary addressable NOTE receipts.

### Patch Changes

- 1c19a58: Teach the loop as Recall, Record, React: review Open Work and Open Messages
  against prior NOTEs and log items, save new plans, findings, and decisions as
  NOTEs, and emit them with the operations they lead to in one batch. The card
  also teaches operation batches, fence nesting, and scopes before its examples,
  and gives membership its own section. The daemon no longer reminds the model to
  NOTE each turn; NOTE storage, curation, and loop completion are unchanged.

## 4.0.0

### Breaking changes

- The root entry is runtime-neutral. Import `ApplicationPort`, `HttpHost`
  and `HttpRouteHandler` from `@plurnk/plurnk-contracts/port`.
  Request-origin and credential APIs take request headers through
  `RequestHeaders`; provider aliases and loop admissions have named types.
- Application action/module scope `world` becomes `daemon`.
- Worker lifecycle APIs use `createWorker`, `kind: "root"` and
  `worker-not-found`. There is no workspace default worker or
  `ensureModelWorker`. Workspace envelopes contain only workspace identity.
- Direct client operations and rollback take an actor rather than a client
  worker. Their administrative loops belong to the workspace runtime actor;
  `cancelLoop` cancels the specific operation and its executions.
- LOOK, `ClientStatement`, `ClientOp`, their validation surface and
  `ApplicationPort.look` are removed. Use the ordinary statement/read contracts.
- Remove `ApplicationPort.executorJsonBodyTags`: executor heading JSON is input,
  and metadata uses its bracketed slot, independently of runtime availability.
- `workerAccounting` replaces `descendantAccounting` and reports the worker
  and descendants over their lifetime.
- AG-UI conformance fixtures use standard message parts and
  `metadata.plurnk`, native outcomes/results/usage, subagent relationships and
  operation-linked interrupts instead of duplicate custom conversation events.

### Additions

- Shared authentication posture, client-secret and password configuration;
  daemon-issued credentials, module-client registration, sign-in inventory,
  revocation and request-origin contracts.
- Durable opaque worker references; workspace attachment by ID, literal name
  or folder-derived default; daemon-supplied project labels.
- Message-admission idempotency; invocation/answering identities on log
  projections; loop timing and opener identity; proposal worker/coordinate and
  optional expiry.
- Functionality preparation cancellation and alias progress, plus explicit
  workspace activation.
- NOTE teaching records plans, findings, decisions and next actions. Initialization
  examples follow the same form.

## 3.3.0

### Minor Changes

- 157cf8f: A members definition is its glob. `members (add)` takes `{"files": ["<glob>",
  "!<glob>"]}` and admits each glob as one definition, all or none, with a receipt
  listing them; `enable`, `disable` and `remove` take `{"file": "<glob>"}`; the
  family serves no `replace`. The operator's `PLURNK_MEMBERS_<alias>=<glob>` key
  is the definition's provenance, shown by `list`. Migration 27 re-keys workspace
  definitions by their glob and drops alias-keyed overrides of service
  definitions. The coordinator gains one seam, `addressing`: a family may name
  definitions by their content, `admit` may return one admission per definition,
  `FunctionalityPreparation.admissions` carries them, and
  `FunctionalityMutationResult` lists `definitions` for such an add. Every file
  miss recovery names the `members (add)` body the family accepts.
- a8df72c: Rollback reverses a worker's settled file mutations after a log coordinate,
  latest first, as the acting client's own operations:
  `rollback({ workspaceId, workerId, clientWorkerId, to })` on the application
  port, `workspace.rollback { to, workerId? }` for a client, and `RollbackReport`
  naming what was restored, the rows skipped (no patch, or reversed already) and
  where drift or a refusal stopped it (#880).

## 3.2.0

### Minor Changes

- 0b7f8b1: Add shared named definition replacement, retaining enabledness and preserving
  the previous publication on refusal. Use it for repeated environment EDITs
  and explicit child environment overrides, and reject fresh skill preparation
  failures when their definitions change. Carry attempt-local admission data
  through preparation without changing live state; schedule replacements and
  retries affect timers and held delivery failures only after publication.

### Patch Changes

- The card is titled "Plurnk Operation Protocol"; its per-turn rule asks for at least one
  NOTE along with other operations; SEND teaches the pathless reply, which addresses the
  oldest Open Message, and the path for completing (`[200]`) or cancelling (`[499]`) a
  specific one.
- 960777f: Clarify that NOTE is a detailed persistent annotation register.
- f383d7d: Clarify the existing Functionality mutation statuses: local creation, settlement,
  and authorization-required are distinct from management-stream completion.
- 42058d0: Teach separate status, finding, decision, and plan NOTEs and explicitly addressed
  message completion. Align continuing-turn notices with the revised NOTE instruction.
- c8b3bb9: Clarify that WAIT yields to child workers and streams, not the user.

## 3.1.0

### Minor Changes

- 0060c82: Run each hosted A2A Task in an ordinary child worker, with related conversation
  available as a retained Context resource. Tasks can progress and be cancelled
  independently without an extra Context worker or a second execution manager.
  Each streaming request observes its own initial snapshot and the durable result.
  
  Support an exact unfinished Loop recipient on the application message boundary;
  late continuations cannot reopen completed Tasks. Make simultaneous first model
  selections reuse the same immutable route instead of failing a uniqueness check.
- 1d585b4: Render each notice in the model packet as one alert callout in the card's own
  form: the level picks the callout, an optional `directive` (`YOU MUST`,
  `YOU SHOULD`, ...) leads, then the factual message and the kind. Notices about
  the model's own output carry a directive; environment notices carry none.

### Patch Changes

- 6769a6a: Card examples: one phrase for fenced operations in the first mandate, a NOTE
  example holding a finding, what it ruled out, what it cannot verify and assumes,
  a decision and the next step, a pattern READ over a glob beside the FIND over
  the same files, the four-integer scope shown on characters within one line with
  its EDIT example, an insert-after example beside insert-before, WORK with a
  delegation example, a two-operand COPY example, curation cut to the chunked READ
  and the KILL whose body survives as a NOTE, and an environment example for `sh`.
- eb33a1f: Teach the card as the Plurnk Annotated Operation Protocol: NOTE as the
  Persistent Internal Annotation Register, a NOTE for every fact, finding,
  conclusion, decision and plan, and the per-turn rule, at least one NOTE with a
  complete status summary and at least one other operation per turn, which the
  daemon's notices quote. All operations except NOTEs become log items; a reply
  code (`[200]` or `[499]`) belongs on the final deliverable SEND alone.
  Delegation and environment detail stay with their references.

## 3.0.1

### Major Changes

- 85bcf56: Make parameterless KILL start the literal final-answer region. Everything after
  its heading belongs to the answer; an early closing fence can no longer discard
  the remainder or expose executable operations. Place operations before KILL.
  Targeted KILL and completion checks retain their existing behavior.
- 85bcf56: Bind worker approvals to durable owners, inherited by child workers. Client
  attachments declare their supported interaction tools; reconnecting owners can
  resume pending approvals. Explicit control attachment may claim runtime-owned
  work but does not silently transfer another client's ownership.
  
  Replace per-loop proposal and attendance policy with server approval settings
  and owner capabilities. A2A contexts now descend from `PLURNK_A2A_PARENT_WORKER`
  (default `_plurnk`); `PLURNK_A2A_PROPOSALS` is retired. Schedule definitions no
  longer accept loop policy. Existing databases upgrade in place.

### Minor Changes

- 69f3ffe: A family's `discover` advertises only the inputs it serves. An adapter declares
  `discovery.inputs` (and `emptyListsAll`), implements `discover` exactly when it
  does, and the coordinator builds the discover input schema from that
  declaration: any other input is refused 400 `arguments-invalid` by the shared
  schema check, naming the field. A family without discovery has no `discover`
  verb; MCP serves one only while `PLURNK_MCP_REGISTRY_URL` names a registry, and
  contains an invalid registry setting. Members discovery takes `query` alone and
  refuses a query naming no path or pattern as `query-invalid`; an empty env
  discovery is the whole catalog and needs no body. The refusals
  `query-unsupported`, `configuration-unsupported`, `source-unsupported`,
  `registry-not-configured`, `query-required` and schedule's `source-required`
  are gone.

### Patch Changes

- 8d9fb11: The AG-UI conformance kit's status snapshot carries every field the daemon
  sends: `waitUntil`, `children` and `descendants`. `OperationResult` no longer
  forbids a top-level `error` member by name; producer-owned members remain open,
  and a failure carries one Problem.
- 85bcf56: Serve AG-UI only at `/agui`, removing the root endpoint. Clients must use the
  advertised URL or append `/agui` to the daemon origin. The HTTP root is available
  to an independent module; when unclaimed it returns 404 after startup. Rootless
  daemons retain the same startup-admission and mount-ownership checks.
- 85bcf56: Replace body-truncated assistant-history operations with one complete
  Previous Emission section at the end of the user packet. The most recent
  emission retains its real bodies, so examples no longer teach destructive empty
  EDIT operations. Older operation results remain in the ordinary curated log.
- 4153042: An owner declares whether a person attends it (`interactive`), beside the
  client tools it implements. A provider-recovery park and a clarification need
  an interactive owner; approval does not, so an automatically approving client
  that nobody attends concludes on a provider failure instead of parking. AG-UI
  reads `forwardedProps.plurnk.interactive`; unstated, nobody attends.
- 6c33cec: Teaching: a turn emitting only a parameterless KILL with the final deliverable
  response ends the loop; a turn with several operations, active workers or open
  streams does not. The card also demonstrates replacing a line range,
  `EDIT (example.md) <@abcde,@fghij>`.
- 06960fc: The provider notice `grammar_unenforced` is now `output_unaccounted`, and its
  message states the two counts: the output tokens billed and the tokens visible
  across content and reasoning.
- f1bbc46: Offer the native `question` tool only to a worker whose owner would receive
  it: an interactive owner that declares the tool. Other workers do not see it
  at turn 0 or in the reserved reference set, and a call is refused with a
  recovery saying nobody is present to answer. The tool is on by default;
  `PLURNK_EXECS_QUESTION=0` remains the operator's switch to remove it.
  Teaching now says SEND carries progress updates and WAIT yields to children
  and streams, without changing either operation's behavior.

## 2.0.0

### Major Changes

- Establish the coordinated 2.0 baseline and independent package versioning. From
  this release onward, each package follows its own SemVer contract; compatible
  unchanged dependencies no longer force synchronized releases. Library and
  extension dependencies declare compatible ranges, while the service records its
  assembled dependency selection. Exact tested compositions accompany releases.
