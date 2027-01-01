# @plurnk/plurnk-acp

## 14.12.1

### Patch Changes

- aace167: Isolate per-session ACP owner interactivity across sibling sessions and
  concurrent control peers, and forward and preserve `tools` in
  `PlurnkAcpClient` and `PlurnkActorSession` across reconnects (#1890).

## 14.12.0

### Patch Changes

- Updated dependencies
- Updated dependencies [36e616a]
- Updated dependencies [30a59f5]
- Updated dependencies [afe244a]
- Updated dependencies [80d6eb7]
- Updated dependencies [b9ab62b]
  - @plurnk/plurnk-contracts@14.12.0
  - @plurnk/plurnk-parser@14.12.0
  - @plurnk/plurnk-client-kit@14.12.0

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

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-client-kit@14.11.0
  - @plurnk/plurnk-contracts@14.11.0
  - @plurnk/plurnk-parser@14.11.0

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

### Patch Changes

- Updated dependencies [a89237a]
  - @plurnk/plurnk-client-kit@14.10.0
  - @plurnk/plurnk-contracts@14.10.0
  - @plurnk/plurnk-parser@14.10.0

## 14.9.1

No changes in this release.

## 14.9.0

### Patch Changes

- Updated dependencies [5774e11]
  - @plurnk/plurnk-contracts@14.9.0
  - @plurnk/plurnk-client-kit@14.9.0
  - @plurnk/plurnk-parser@14.9.0

## 14.8.0

### Patch Changes

- Updated dependencies [f0bd571]
  - @plurnk/plurnk-client-kit@14.8.0
  - @plurnk/plurnk-contracts@14.8.0
  - @plurnk/plurnk-parser@14.8.0

## 14.7.1

No changes in this release.

## 14.7.0

### Minor Changes

- Harden socket-activated (`LISTEN_FDS=1`) hibernation quiescence and native `globalThis.WebSocket` `ErrorEvent` / `401` / `503` pre-handshake handling across Core, ACP, Schedule, and `PlurnkAcpClient` (`#1818`); add `/version` and `formatVersionReport` in `@plurnk/plurnk-client-kit` and `"model"`-tier `{§reno}` runtime CLI-wrapper normalization (`node -e`, `python3 -c`, `sh -c`) in `@plurnk/plurnk-parser` (`#1821`); add `--include-live` and `--test-witness` live-tier witness linkage to `@plurnk/plurnk-spec-check` and subprocess `NODE_V8_COVERAGE` aggregation (`#1819`); and consolidate the 7 VM claims into `ARCHITECTURE.md` (`#1816`).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-client-kit@14.7.0
  - @plurnk/plurnk-contracts@14.7.0
  - @plurnk/plurnk-parser@14.7.0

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

### Patch Changes

- Updated dependencies [6ded04e]
  - @plurnk/plurnk-contracts@14.6.0
  - @plurnk/plurnk-client-kit@14.6.0
  - @plurnk/plurnk-parser@14.6.0

## 14.5.0

### Minor Changes

- 6678527: Project honest `exhausted` state across settled `"once"` and active
  `VALUE=DATE` schedules, add first-class `status` and `exhausted` filters on
  `schedule` `list`, and support opt-in `ephemeral: true` automatic retirement
  (retaining completed `VALUE=DATE` calendar obligations until end-of-day
  midnight) (#1805).

### Patch Changes

- 4755c71: Resolve the target session's canonical name in
  `GET /acp/<workspace>/<session>/messages` instead of falling back to
  `<workspaceId>#session1`, preserving client `messageId` extraction and
  preventing duplicate user messages on non-`session1` sessions (#1808).
- dcc65bb: Atomically delete `session://<name>/*` entries across the deleted session
  subtree on `deleteSession`, and enforce cross-session capability confinement on
  absent or higher-privilege `session://<other>/<path>` targets across model
  dispatch, non-text/shrinking `writeEntry`, and HTTP `/entries` (#1807).
- Updated dependencies [6678527]
- Updated dependencies [4cf45ec]
  - @plurnk/plurnk-contracts@14.5.0
  - @plurnk/plurnk-client-kit@14.5.0
  - @plurnk/plurnk-parser@14.5.0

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

- Updated dependencies [5108631]
- Updated dependencies [d67ddc6]
  - @plurnk/plurnk-contracts@14.4.0
  - @plurnk/plurnk-parser@14.4.0
  - @plurnk/plurnk-client-kit@14.4.0

## 14.3.0

### Minor Changes

- c6f79ac: Project full multi-role principal capabilities (`acp`, `session`, `actor`,
  `files:*`, `schedule:*`) onto `_meta.plurnk.policy` and `workspace.list`, and
  add monotonic `Plurnk-Assume-Scope` / `assume_scope` request capability
  attenuation across HTTP, SSE, and WebSocket admissions (#1795).
- - **Multi-Role Principal Attenuation, Monotonic Disable & Scoped Session Overview:** Project multi-role principal capabilities and per-request scope attenuation (#1795), filter `session/list` and `workspace.sessions` by session capability ceiling (#1795), and enforce monotonic Functionality `disable` ceilings across `service`, `workspace`, and `session` scopes for both client actions and model tools (#1798).
  - **Settled `op.exec` Streams, `!` vs `!!` Composer Sigils & Client-Kit Parity:** Settle non-detached `op.exec` runtime execution streams in `@plurnk/plurnk-acp` via shared `@plurnk/plurnk-contracts` `resolveExecutionStreamTarget` and `summarizeExecutionChannels` helpers (fixing `/sh/sh/` prefix doubling on scheduled `plurnk.sh` steps, #1800), split passive `! <command>` vs turn-submitting `!! <command>` (`formatShellTurnPrompt`) in `@plurnk/plurnk-client-kit` (#1800), and add MCP fence/server expression parity, HTTP/persona flags, `/actors`, and `/read` & `/find` URI helpers (#1796).
  - **Non-Exclusive Schedule Gate, `/share` Streaming, PCRE Flag RENO & Standards/HTML Fixes:** Serialize snapshot-free `schedule` mutations without `#workspaceGate` turn exclusivity (#1797), release `/share` generation leases before streaming (#1794), RENO-lower leading PCRE inline flags in unslashed `find`/`read` matchers (#1784), honor HTTP `Content-Type` charsets via WHATWG `TextDecoder` (#1789), complete `jsdom` HTML-to-Markdown word-boundary handling (#1787, #1788), and update `@agentclientprotocol/sdk` (`^2.16.1`), `diff` (`^10.0.1`), `exifreader` (`^4.59.0`), `glob` (`^15.0.12`), `minimatch` (`^11.0.23`), `music-metadata` (`^13.6.5`), and `@opencode-ai/models` (`^0.0.176`) (#1790, #1793, #1795, #1800).

### Patch Changes

- 0bb5853: Adopt `@agentclientprotocol/sdk` 2.16.1 and `diff` 10 (patch-format
  correctness: quoted special-character filenames, no trailing header tabs,
  stricter `parsePatch` header pairing) along with `@cfworker/json-schema`
  4.2.0, `@opencode-ai/models` 0.0.175, and `music-metadata` 13.7.0 (#1793).
- Updated dependencies [c6f79ac]
- Updated dependencies
- Updated dependencies [e7a84d0]
  - @plurnk/plurnk-contracts@14.3.0
  - @plurnk/plurnk-client-kit@14.3.0
  - @plurnk/plurnk-parser@14.3.0

## 14.2.0

### Minor Changes

- Add key-name-indifferent encrypted write-only `secret?: boolean` config writes at `workspace` and `service` scopes, workspace-scoped BYOK provider credentials/aliases/endpoints, and `PLURNK_PROVIDERS_PUBLIC_ONLY` / `PLURNK_PROVIDERS_HTTPS_ONLY` outbound SSRF confinement (#716); add `workspace.files.mkdir` (`_plurnk/workspace/files/mkdir`) and `kind: "dir"` empty-folder projection across rooted and headless workspaces (#718); prevent `PlurnkActorSession` background prompt auto-reconnect after mid-flight transport disconnect (#714); wire downstream Homebrew/Arch distribution updates and zero-secret GitHub Actions verification into release finalization and CI (#708, #709, #717); and update `@plurnk/plurnk-web` (`^14.1.0`), `@opencode-ai/models` (`^0.0.174`), `glob` (`^15.0.10`), and `minimatch` (`^11.0.22`) (#706, #717, #719).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.2.0
  - @plurnk/plurnk-client-kit@14.2.0
  - @plurnk/plurnk-parser@14.2.0

## 14.1.0

### Minor Changes

- - **Agentic Operating Environment Tenancy, SCIM 2.0 Actors & Local Operator WAG:** Add 3-role tenancy isolation (`workspace`, `actor`, `steward`), monotonic session capability-scope ceilings (`sessions_capability_scope_monotonic`, SQLite migration `042`), SCIM 2.0 actor profile claims and `mergeScimActorProfile`, causal `targetActor` gate isolation, embedded `PlurnkActorSession` / application SDK helpers, and IdP-free local operator WAG token assertions (#687, #688, #691, #695, #697, #698, #699, #700).
  - **Unified RFC 5545 / RFC 8984 Obligations, Event Triggers & Cold Outcomes:** Extend `schedule` with RFC 5545 `VALUE=DATE` / bare `DTSTART` calendar rules (`@plurnk/plurnk-schedule/rules` and `scheduleEnvDefaults`), RFC 8984 Task obligations (`review`/`done`/`fail`/`due` transitions), declarative `on` event triggers (`plurnk.*` and `mcp.*`), unified attenuated session principal authority, and cold `FunctionalityAdapter.coldOutcomes` projections preserving dormant residency state (#693, #698, #700).
  - **Workspace `/entries` CAS, Lazy SEP-2640 MCP Skills & Peer-MCP RENO:** Add conditional `ETag` / `If-Match` workspace `/entries` CAS (`workspace:///` and `session://<name>/`), `workspace/entry-changed` and cold `session/replied` Watch parity, reply media attachments, declarative `PLURNK_MCP_<alias>_SKILLS` with lazy on-demand SEP-2640 skill asset materialization, peer-MCP RENO normalization (`<server>.<verb>` and 1-tool `## Summary` parameter signature projection), `done` RENO `text` + `data` preservation, `@agentclientprotocol/sdk` `^2.16.0` (`schema-v2.0.0-beta.9` Token Usage RFD `token_usage` and `usage_update.cumulativeUsage`), and `@earendil-works/pi-ai` `1.11.0` `schema_enforcement_failed` structured-output retries (#692, #695, #696, #698, #699, #702, #703, #704).

### Patch Changes

- Updated dependencies
- Updated dependencies [94645f7]
  - @plurnk/plurnk-client-kit@14.1.0
  - @plurnk/plurnk-contracts@14.1.0
  - @plurnk/plurnk-parser@14.1.0

## 14.0.0

### Major Changes

- - **Breaking — `@plurnk/plurnk-client-kit` Extraction & `13.0.0` SQLite Support Floor:** Extract DOM-safe interactive slash, schedule, and family command parsers/formatters, browser OAuth 2.1 PKCE helpers, SSE watch/notification stores, and session UI projections from `@plurnk/plurnk-contracts` into `@plurnk/plurnk-client-kit` (`#684`), and re-found the SQLite migration baseline at the `13.0.0` terminal schema (`041_baseline.sql`, schema version `41`; `13.0.0` databases open seamlessly in place while pre-`13.0.0` databases must migrate through `13.x` first, `#686`). Upgrade `@plurnk/plurnk-service`, `@plurnk/plurnk`, and `@plurnk/plurnk-web` to `14.0.0` together.
  - **Reflective Emission Normalization (RENO) & Multi-Edit Lowering:** Codify and enforce Reflective Emission Normalization across `MANIFESTO.md`, `plurnk-parser/SPEC.md`, and `audit:reno` (`#682`, `#683`), normalizing post-training multi-edit tool names (`multi_edit`, `edit_file`, `str_replace_editor`, `apply_edits`, `write_file`), top-level `edit([...])` arrays, hunk array aliases (`Edits`, `changes`, `replacements`, `hunks`, `operations`), cross-file per-item `path`s, `old_str`/`new_str`/`replace_all: true`, mutating `"N,-N"` and 3-mark truncated insert ranges, runtime discovery probes (`plurnk` `describe`/`help`/`list`/`glob`), scheme-miss URIs, and non-HTTP `headers` pagination shorthands into canonical `mcp` operations (`#680`, `#681`, `#683`).
  - **`CRLF` Line-Ending Preservation, Turn-0 `edit` Teaching & Core Organ Decomposition:** Preserve uniform `\r\n` and `\r` line separators across multi-line whole-line and zero-width column-1 edits in `Slicer`, teach canonical `1,1,1,1` insert coordinates and multi-hunk `edits: [...]` batching on the Turn-0 `edit` tool summary (`#680`), and decompose `plurnk-core/src/` into explicit domain subdirectories (`observe`, `sql`, `config`, `content`, `launch`, `teaching`, `session`, `schemes`, `packet`, `loop`, `evidence`, `server`) with boundary enforcement (`#685`).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.0.0
  - @plurnk/plurnk-client-kit@14.0.0
  - @plurnk/plurnk-parser@14.0.0
  - @plurnk/plurnk-schemes@14.0.0
  - @plurnk/plurnk-modules@14.0.0

## 13.0.0

### Patch Changes

- @plurnk/plurnk-contracts@13.0.0
  - @plurnk/plurnk-modules@13.0.0
  - @plurnk/plurnk-parser@13.0.0
  - @plurnk/plurnk-schemes@13.0.0

## 5.4.2

### Patch Changes

- Upgrade runtime dependencies to registry latest: `@agentclientprotocol/sdk` (`^2.13.2`), `jose` (`^6.3.1`), `marked` (`^18.4.1`), and `@opencode-ai/models` (`^0.0.159`) (#1703, #1704).

## 5.4.1

### Patch Changes

- Preserve `403 update-disabled` `ProblemDetails` in `service.update` (`#1691`) and upgrade `@agentclientprotocol/sdk` to `^2.13.0` (`#1702`).

## 5.4.0

### Minor Changes

- Add Stage 1 `$XDG_CONFIG_HOME/plurnk/conf.d/*.{conf,env}` drop-ins, `mcp.d/*.json` drop-ins beneath `mcp.json`, opt-in `system` vendor roots (`$XDG_CONFIG_DIRS`), and `PLURNK_SERVICE_EXEC_ENV_INCLUDE` (`#1685`), add `*_API_KEY_FILE` credential indirection, `StartedModule.reload()`, and `SIGHUP` Watch broadcasts (`#1682`), add `ServiceUsageStatus`, `service.usage.status`, and offline `plurnk-service usage` (`#1683`), add capability-checked heterogeneous route chains and failover (`#1684`), add host-only schedule recurrence and count caps (`#1678`) and workspace host-effect burst circuit breakers (`#1671`), and stop auto-vivifying uncreated workspaces on `_plurnk/action` (`404 workspace-not-found`, `#1676`).

### Patch Changes

- Eradicate `404` and state/policy recovery bloviation (`FILE_MISS_RECOVERY`), tier-match parser working forms (`mcp(...)` vs `<server>.<tool>(...)`), separate `Notice.directive` from `Notice.message`, and eliminate `title` + `detail` stuttering (`#1690`), classify deterministic provider/skill/HTTP permafails (`retryable: false`) and strip internal operator recovery mechanics and host paths from model-facing diagnostics (`#1675`), and refresh `@opencode-ai/models` (`0.0.158`), `glob` (`^15.0.2`), and `music-metadata` (`^13.1.0`) (`#1677`, `#1680`).
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @plurnk/plurnk-contracts@12.3.0

## 5.3.0

### Minor Changes

- 4a0b9b4: Unwrap ACP JSON-RPC `RequestError.data` (`data.problem ?? data`) in
  `Problems.fromError()`, emit causal `originMessageId` and `workspaceId` on live
  and replayed `agent_message_chunk` `_meta.plurnk` updates, and exempt passive
  `session.reference.read` lookups from resetting daemon `idleSince` (#1669).

### Patch Changes

- af9c5f0: Export browser-safe IEC storage formatters (`formatBytes`, `parseStorageSummary`,
  `formatStorageStatusReport`, `formatStorageReclaimReport`), MCP resource URI
  helpers (`buildMcpResourceUri`, `resourcePath`), and parameter-stripping MIME
  taxonomy / media suffix helpers (`classifyMimetype`, `extensionForMimetype`,
  `mimetypeForExtension`) from `@plurnk/plurnk-contracts`, export streaming
  `AF_UNIX` `createUnixSocketFetch` from `@plurnk/plurnk-contracts/port`, and
  align default `PLURNK_SCHEMES_HTTP_USER_AGENT` to
  `"Plurnk/1.0 (+https://plurnk.xyz)"` (#1670).
- 83d8163: Ensure `service.storage.status`, `storage:///`, and `plurnk.storage` `status`
  execute strictly read-only (`readOnly: true`), stop triggering emergency stream
  segment trimming from `StorageAccounting.status()` on `pressure` or content
  deletion, and scope workspace-quota emergency stream head-segment rotation to
  the breached `workspaceId` so unrelated workspaces retain their stream history
  (#1667).
- Updated dependencies [4a0b9b4]
- Updated dependencies [af9c5f0]
- Updated dependencies [fafbd4d]
- Updated dependencies [859fd44]
  - @plurnk/plurnk-contracts@12.2.0

## 5.2.0

### Minor Changes

- 7c06ba3: Send `_plurnk/action` target routing hints on the top-level action envelope in
  `PlurnkAcpClient.action()` while stripping non-schema target keys on
  workspace/session module actions, expose client connection/handler lifecycle
  seams and optional server peer metadata on `@plurnk/plurnk-acp`, bound
  `BrowserOAuthClient` HTTP and Web Lock waits under `timeoutMs` with isolated
  caller `AbortSignal` handling, and support dotted skill names in
  `buildPromptBlocks()` (#1663).

### Patch Changes

- f0d328b: Preserve `PlurnkAcpClient` cursor tracking (`latestCursorId` and reconnect
  `_plurnk_cursor` delta replay) when `resumeSession` or `ensureSession` attaches
  using an unqualified `sessionId` (#1658).
- 8c3ed2e: Align operator and integrator documentation across `INSTALL.md` and package
  READMEs with the runtime-neutral `v11` ACP/Watch/OAuth client SDKs,
  `service.<family>` Functionality overlays, per-server encrypted MCP secrets, and
  live encrypted `plurnk-service config set <KEY>` secret storage (#1660).
- 58f5507: Decompose >1,500-LOC orchestrator modules (`plurnk-mcp` `Module.ts`,
  `plurnk-acp` `actions.ts`, and `plurnk-core` `Daemon.ts`, `service.ts`,
  `Dispatcher.ts`, and `Exec.ts`) into cycle-free domain collaborators (#1662).
- 84d7397: Support optional client-only `secrets` on `service.mcp.{add,replace}` and
  `workspace.mcp.{add,replace}` staged into initial connection preparation before
  committing to `SecretStore`, eliminating cold-preparation `502` failures when
  adding `${SECRET}`-parameterized MCP servers while keeping `secrets` excluded
  from `McpServerDefinition`, SQLite, and model-originated `plurnk.mcp`
  operations (#1661).
- Updated dependencies [7c06ba3]
- Updated dependencies [8c3ed2e]
  - @plurnk/plurnk-contracts@12.1.0

## 5.1.0

### Minor Changes

- be6b390: Complete pre-v11 consumer integration capabilities: passive cold-wake linger
  (`PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC`), discrete `service/hibernating` Watch
  notifications, Unix domain socket listening (`PLURNK_SOCKET`, `--socket`,
  `AF_UNIX` `LISTEN_FDS=1`, and `EX_TEMPFAIL` `75` on `EADDRINUSE`), service-tier
  provider credential scope isolation, shared contract and MCP URI helpers, ACP
  media attachment filename/extension preservation, causal `originMessageId`
  propagation across replies and gates, durable `session.reference.*` ACP actions
  with `workspaceId` on `session/replied`, and `?passive=1` `service.storage.status`
  quiescence exemption (#1636, #1637, #1639, #1640, #1641, #1642, #1643, #1644, #1645).
- bca4b01: Add non-obligating passive (`reply: false`) and active cast (`reply: false,
  wake: true`) message delivery across `plurnk.send`, `ApplicationPort.runLoop`,
  and ACP `session/prompt` (`_meta.plurnk`) (#1615).
- 17b3518: Add producer-owned Passive Streams (`stream.append`, `stream.close`, continuous
  MCP resource watches, and coalesced `{§env-delta}` updates), retire the static
  SQLite content length ceiling, and replace single-cell stream buffers with
  line-segmented SQLite forever streams (`entry_channel_segments`) with FIFO head
  rotation (#1634).
- ea75954: Ship runtime-neutral `NotificationsClient` (`parseSseByteStream`, `buildNotificationsUrl`,
  live `WatchState` reduction, `Last-Event-ID` replay, `401` refresh, and `?passive=1`
  `service/hibernating` pause/wake) in `@plurnk/plurnk-contracts` and `PlurnkAcpClient`
  (`PermissionGateController`, `ElicitationGateController`, Streamable HTTP + WebSocket
  `?passive=1` transports, typed `_plurnk/action` calls, `ensureSession`, and reconnect
  `_plurnk_cursor` delta replay) in `@plurnk/plurnk-acp/client` (#1638).

### Patch Changes

- 649222e: Drop live `-- INIT:` triggers referencing `log_entries` and `contents` before
  rebuilding tables in migration `034_passive_streams.sql`, and wire
  `projection: "messages"` and message-coordinate `_plurnk_cursor` advancement
  into `PlurnkAcpClient` (#1648, #1649).
- Updated dependencies [be6b390]
- Updated dependencies [bca4b01]
- Updated dependencies [17b3518]
- Updated dependencies [ea75954]
- Updated dependencies [d6ecb57]
  - @plurnk/plurnk-contracts@12.0.0
  - @plurnk/plurnk-parser@6.2.0
  - @plurnk/plurnk-schemes@4.0.0

## 5.0.0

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
- Align `/acp` with the `v10.0.0` exterior Watch and single-pass directory
  contracts (#1601):
  - Consume `log/entry` over `ApplicationPort.subscribeToRuntimeStream` while
    discrete Watch transitions stay on `subscribeToEvents`.
  - Project `parentName`, `parentOrigin`, `persona`, and `opening` on
    `session/list` entries alongside top-level `_meta.plurnk.proposals` and
    `interactions` so directory clients hydrate in one request.
  - Retire the vestigial `notifications` field from `_plurnk/action` `discover`
    (`{ schemaVersion: 1, actions, display }`).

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

### Patch Changes

- 616f03c: Bump `ws` from `^8.23.0` to `^8.23.1` (#1598).
- Updated dependencies [eb0293a]
- Updated dependencies [12055f7]
- Updated dependencies [9319f97]
- Updated dependencies [1f24586]
- Updated dependencies [3d53337]
  - @plurnk/plurnk-contracts@11.0.0
  - @plurnk/plurnk-parser@6.1.0

## 4.1.0

### Minor Changes

- da974aa: Add `PLURNK_AUTH_DELEGATES` and `canDelegateActor` bearer claim support so
  authenticated bridges can attribute non-default exterior `_meta.plurnk.actor`
  speakers while keeping ordinary users pinned to their JWT `sub` (#1566).
- 11b9e32: Add operator-enforced project-root and membership confinement
  (`PLURNK_SERVICE_PROJECT_ROOT_BASE`, `ApplicationDaemonPolicy`, and ACP
  `initialize` `_meta.plurnk.policy`) (#1563).

### Patch Changes

- Updated dependencies [da974aa]
- Updated dependencies [f4c6ae9]
- Updated dependencies [8032dbd]
- Updated dependencies [11b9e32]
- Updated dependencies [4563cf3]
  - @plurnk/plurnk-contracts@10.1.0

## 4.0.0

### Major Changes

- fedefcf: Default the `:1066` loopback listener to zero-password access with browser
  same-origin CSRF and loopback DNS-rebinding defenses (`admitBrowserOrigin`),
  retire the in-daemon OAuth 2.1 server, password hashing, and host
  `secret`/`credentials` files, and repurpose `@plurnk/plurnk-auth` into an
  optional `jose`-backed external OIDC / OAuth 2.1 resource server
  (`PLURNK_AUTH_ISSUER`, `PLURNK_AUTH_CLIENT_ID`, `PLURNK_AUTH_AUDIENCE`,
  `PLURNK_AUTH_CALLBACK`, `PLURNK_AUTH_SCOPES`, `PLURNK_AUTH_USERS`) serving
  RFC 9728 `/.well-known/oauth-protected-resource` (#1547).
- 380eec0: Retire `.env`-mutating `service.env.*` and `models.local` actions, scope
  `ProposalPolicy` (`mode`) to the session and single-loop `?` prompt override
  (`027_session_proposal_policy.sql`), enforce `ModelCatalogQuery` `limit <= 100`,
  and share interactive slash-command completion across clients (#1545).
- 13a6974: Unify exterior actor attribution across `SEND`, `/acp`, and `/mcp`, erase
  `plurnk-acp`'s per-subject `isNamedPrincipalPeer` wire filtering so every
  admitted ACP peer receives the full unfiltered ACP v2 stream and `openMessages`
  visibility, and rename `_meta.plurnk.voice` / `voices` to `actor` / `actors`
  (#1548).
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
- d006146: Align exterior actor admission and slash-command boundaries (`#1553`, `#1555`,
  `#1557`), expose `log.read` loop-window parameters, mark `/script`
  terminal-only, enforce `PLURNK_PROVIDERS_RAWBODY` as `0 | 1`, rename
  `PLURNK_META_ACCEPTANCE_TIMEOUT_MS`, and erase post-`#1550` `.items`/`.enabled`
  compatibility shims (`#1559`).

### Patch Changes

- 0ec73cf: Exclude unanswered Open Messages from `## Log Curation.largest` and name
  retired `message://` coordinates in `log_curated`; return `204` with a 1-turn
  observation when `kill` targets an already-terminated `exec:///` stream; and
  retire `kill` `note` distillation, coercing model-tier `note` to `aside`
  (#1535).
- 95c20d4: Move `MCP_WIRE_TOOL` to `@plurnk/plurnk-contracts`; clean up provider error
  classes, Google/Bedrock fetch and non-image media projection, and `<think>`
  preservation; bound concluded stream maps and split `Module.test.ts` in
  `plurnk-acp`; cache compiled `/mcp` tool schemas; unify `ProposalLifecycle`
  diffs on `diff`; remove 0-byte `POLICY.md` and dead table stripping; rebalance
  `SPEC.md` contracts and `plurnk-spec-check`; and split offline `deps:check`
  from `deps:drift` (#1534).
- Updated dependencies [b7af995]
- Updated dependencies [0ec73cf]
- Updated dependencies [26a53d2]
- Updated dependencies [c944ab3]
- Updated dependencies [fedefcf]
- Updated dependencies [380eec0]
- Updated dependencies [84800f9]
- Updated dependencies [13a6974]
- Updated dependencies [994085a]
- Updated dependencies [48c9599]
- Updated dependencies [13b5960]
- Updated dependencies [d006146]
- Updated dependencies [d5c9190]
- Updated dependencies [95c20d4]
- Updated dependencies [d136818]
  - @plurnk/plurnk-contracts@10.0.0
  - @plurnk/plurnk-modules@5.0.0
  - @plurnk/plurnk-parser@6.0.0

## 3.0.0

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
- Updated dependencies
- Updated dependencies
  - @plurnk/plurnk-contracts@9.0.0
  - @plurnk/plurnk-parser@5.1.0

## 2.0.0

### Major Changes

- Adopt ACP v2 `2.7.0` `SessionReference` (`{ type: "session", sessionId }` preceded by `subagent_update`) on session-targeting `tool_call_update`s, advertise `session.prompt.audio` and admit `audio` prompt content blocks, and report live package `info.version` on `initialize`.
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

### Patch Changes

- 2be0585: Scope `## Log Curation` (`tokens`, `budget`, `percent`) and client
  `curationWeight` / `curationBudget` gauges to curatable log room by
  subtracting the non-curatable packet floor (`#1476`), route stateless `>= 400`
  refusals, `204`/`304` mutation no-ops, and `budget_exceeded` /
  `continued_without_note` advisories through transient one-turn `## Notices`
  (`loop_notices` and `notice_log_cursor`), surface provider
  generation/response-contract strikes and `max-commands-exceeded` rail rows
  cleanly to ACP clients (`#1478`), and update the bundled model catalog
  (`#1477`).
- Updated dependencies [2be0585]
- Updated dependencies [d0e6618]
  - @plurnk/plurnk-contracts@8.0.0
  - @plurnk/plurnk-parser@5.0.0

## 1.6.0

### Minor Changes

- 36830a8: Adopt `@agentclientprotocol/sdk` `2.7.0` `replay_complete` session replay
  boundaries, inline `skill` prompt content blocks and `available_commands_update`
  skill entries, and `session/fork` option metadata.

### Patch Changes

- 6fa0d9a: Bump `music-metadata` to `^12.5.0` and `ws` to `^8.23.0`.
- 9cc7191: Settle ended loop mailboxes atomically in SQLite with nullable `response_id`
  `'DOWN'` `499` completions across all sender schemes, re-queue unreceived
  follow-ups onto recovery loops, enforce open-loop and terminal-completion
  baseline guards, and expose `ApplicationPort.readOpenMessages` as the single
  open-message authority (#1467).
- 0a1a1cd: Name embedded `resource` and `image` prompt attachments by their URI's last
  decoded path segment rather than the whole URI, so a `file:///diagram.png` image
  publishes as `session://<session>/attachments/<hash>/diagram.png` and stays
  readable by that path (#1460).
- Updated dependencies [9cc7191]
- Updated dependencies [36830a8]
- Updated dependencies [2bb831e]
- Updated dependencies [594047d]
  - @plurnk/plurnk-contracts@7.5.0
  - @plurnk/plurnk-parser@4.6.0

## 1.5.0

### Minor Changes

- Canonicalize Heredoc Code Mode (`<<<EOF`) across parser, serializer, teaching, and contracts, unify operation payloads on `{ text }` while retiring `plurnk.todo` (`plan_update`) and stream `metadata` and `lifetime` fields, remove `PLURNK_SERVICE_PROMPT_PREVIEW` and `PLURNK_SERVICE_LOG_BUDGET_SUMMARY`, adopt `@agentclientprotocol/sdk` `2.6.0` `session/options` (`initialConfigOptions`) and modularize session command, option, and overview bindings, add `/personas` family slash commands, OAuth 2.1 `requested_subject` token exchange, principal-scoped ACP v2 live streams, `_plurnk_telemetry`, windowed session resume with reset reasoning/plan state across same-connection reattachments, multi-select `question` options, and paginated `log.list` / `log.read` (`openOnly`, `sender`, `recipient`, `offset`), and lower the packet token floor to `~2,948` (#1412 #1419 #1420 #1421 #1422 #1423 #1424 #1425 #1426 #1427 #1428 #1429 #1430 #1431 #1432 #1433 #1434 #1435 #1436 #1437 #1438 #1439 #1440 #1447 #1448 #1449 #1451 #1457).

  ### Operator Migration Guide (5.x to 6.0.0)

  - **Upgrade client and daemon together:** Upgrade `@plurnk/plurnk` and `@plurnk/plurnk-service` to `6.0.0`.
  - **SQLite Schema Migrations (`015`–`018`, `{§db-migrations}`):** Chapters `015_session_message_keys.sql` (`session_messages` composite foreign keys and cascade deletes), `016_drop_unused_columns.sql` (retiring unused `streams.metadata`, `streams.lifetime`, `sessions.CompactionSummary`, `sessions.CompactionThroughLoop`, and `turns.parse_advisory` columns), `017_pending_derivation_indexes.sql` (partial indexes for incremental `SearchIndex.maintain`), and `018_content_dedup_payloads.sql` (interning `turn_sources` and `log_entries` payloads into `contents`) run automatically in place on any database at or above the `5.0.0` support floor (`user_version >= 11`).
  - **Removed Configuration Knobs (`{§configuration-panel}`):** `PLURNK_SERVICE_PROMPT_PREVIEW` and `PLURNK_SERVICE_LOG_BUDGET_SUMMARY` are retired; remove them from `.env` files if present.
  - **Model-Facing Heredoc Syntax (`{§code-grammar}`):** Canonical Code Mode emits `await`-free `<service>.<tool>({ ... })` calls with `<<<EOF` heredoc delimiters for multiline values, and `note`, `send`, `work`, `fork`, `done`, `fail`, and `kill` carry their body in `text`.

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@7.4.0
  - @plurnk/plurnk-parser@4.5.0

## 1.4.0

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

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@7.3.0
  - @plurnk/plurnk-parser@4.4.0

## 1.3.1

### Patch Changes

- 8798220: Handle `/mcp oauth <alias> [callback-url]` in `parseFamilyCommand` and
  `executeSlashCommand` via `workspace.mcp.oauth.begin` and
  `workspace.mcp.oauth.complete` (#1402).

## 1.3.0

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

### Patch Changes

- Updated dependencies [4c9309c]
  - @plurnk/plurnk-contracts@7.2.0
  - @plurnk/plurnk-parser@4.3.0

## 1.2.0

### Minor Changes

- - Add the `personas` Functionality family (`persona://<name>/PERSONA.md`, `plurnk:///personas/personas.md`, `plurnk_personas`, and `workspace.personas.*` ACP actions) with `EDIT` and `KILL` support on `persona://` and `--persona` in `orientation` (`#1371`).
  - Export the closed `LOG_ENTRY_KINDS` union and `isLogEntryKind` guard from `@plurnk/plurnk-contracts`, simplify `logEntry.sql` and `TurnSources.sql` to direct column projections, and omit the redundant `NOTE` packet row object when the note emission is already materialized in the packet (`#1372`, `#1373`, `#1374`, `#1376`, `#1377`).
  - Reconcile ACP stream, `WAIT`, descendant replay, history-ceiling, and passive `session/resume` contracts and specifications (`#1375`, `#1378`, `#1379`).
  - Verify route-dependent provider credentials (`plurnk-service config verify`), scope the packaged systemd unit to `--user`, and erase retired GBNF and grammar-rail support (`#1363`, `#1364`, `#1365`, `#1366`, `#1367`, `#1369`, `#1370`).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@7.1.0

## 1.1.2

### Patch Changes

- Unify ACP proposal and execution `toolCallId` on canonical `L/T/S` coordinates (`#1358`), enforce watched protocol dependency ledger and ACP v2 surface checks (`#1359`), and preserve `configId: "model"` with ready catalog selectors and workspace configuration notices on zero-alias installs (`#1360`).

## 1.1.1

### Patch Changes

- Emit ACP `WAIT` and `WORK`/`FORK` completion events, order streamed `output_rx` chunks after `tool_call`, scope `notice/event` to its owning session, project session-wide aggregate spend and parked loop state (`#1356`), replace compound `PLURNK_PROVIDERS_COST` with scalar `PLURNK_PROVIDERS_COST_<CATEGORY>` knobs, wire cost estimation into `compatibleProvider`, restore OpenAI-compatible streaming usage and normalize `llama-server` `timings` and `reasoning_content` chunk counts, and clarify curation phrasing on `plurnk.md` (`#1357`).

## 1.1.0

### Minor Changes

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

### Patch Changes

- Updated dependencies [39a8617]
  - @plurnk/plurnk-contracts@7.0.0
