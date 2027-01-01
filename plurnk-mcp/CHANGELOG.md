# @plurnk/plurnk-mcp

## 14.12.1

No changes in this release.

## 14.12.0

### Minor Changes

- d6ee6da: Implement SEP-2127 MCP Server Cards (`GET /mcp[/<workspace>[/<session>]]/server-card`)
  and AI Catalog (`GET /.well-known/ai-catalog.json`), plus outbound Server Card
  and AI Catalog host discovery with same-origin HTTPS `extensionsInfo` security
  enforcement (#1785).

### Patch Changes

- 36e616a: State the `plurnk` `read`/`find` mechanism on projected `<server>:///` catalog
  headers (including returned `<server>:///resources/` tool links) and unwrap
  echoed `<scheme://...>` autolinks and `<scheme://...> — <label>`
  `resource_link` receipts in `parsePath` (#1884).
- Updated dependencies
- Updated dependencies [9d21f2e]
- Updated dependencies [36e616a]
- Updated dependencies [30a59f5]
- Updated dependencies [b9ab62b]
  - @plurnk/plurnk-contracts@14.12.0
  - @plurnk/plurnk-meta@14.12.0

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
  - @plurnk/plurnk-contracts@14.11.0
  - @plurnk/plurnk-meta@14.11.0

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
  - @plurnk/plurnk-contracts@14.10.0
  - @plurnk/plurnk-meta@14.10.0

## 14.9.1

No changes in this release.

## 14.9.0

### Patch Changes

- Updated dependencies [5774e11]
  - @plurnk/plurnk-contracts@14.9.0
  - @plurnk/plurnk-meta@14.9.0

## 14.8.0

### Patch Changes

- @plurnk/plurnk-contracts@14.8.0
  - @plurnk/plurnk-meta@14.8.0

## 14.7.1

No changes in this release.

## 14.7.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.7.0
  - @plurnk/plurnk-meta@14.7.0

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
  - @plurnk/plurnk-meta@14.6.0

## 14.5.0

### Patch Changes

- Updated dependencies [6678527]
- Updated dependencies [4cf45ec]
  - @plurnk/plurnk-contracts@14.5.0
  - @plurnk/plurnk-meta@14.5.0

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
  - @plurnk/plurnk-meta@14.4.0

## 14.3.0

### Minor Changes

- c6f79ac: Project full multi-role principal capabilities (`acp`, `session`, `actor`,
  `files:*`, `schedule:*`) onto `_meta.plurnk.policy` and `workspace.list`, and
  add monotonic `Plurnk-Assume-Scope` / `assume_scope` request capability
  attenuation across HTTP, SSE, and WebSocket admissions (#1795).

### Patch Changes

- Updated dependencies [c6f79ac]
- Updated dependencies
  - @plurnk/plurnk-contracts@14.3.0
  - @plurnk/plurnk-meta@14.3.0

## 14.2.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.2.0
  - @plurnk/plurnk-meta@14.2.0

## 14.1.0

### Minor Changes

- - **Agentic Operating Environment Tenancy, SCIM 2.0 Actors & Local Operator WAG:** Add 3-role tenancy isolation (`workspace`, `actor`, `steward`), monotonic session capability-scope ceilings (`sessions_capability_scope_monotonic`, SQLite migration `042`), SCIM 2.0 actor profile claims and `mergeScimActorProfile`, causal `targetActor` gate isolation, embedded `PlurnkActorSession` / application SDK helpers, and IdP-free local operator WAG token assertions (#687, #688, #691, #695, #697, #698, #699, #700).
  - **Unified RFC 5545 / RFC 8984 Obligations, Event Triggers & Cold Outcomes:** Extend `schedule` with RFC 5545 `VALUE=DATE` / bare `DTSTART` calendar rules (`@plurnk/plurnk-schedule/rules` and `scheduleEnvDefaults`), RFC 8984 Task obligations (`review`/`done`/`fail`/`due` transitions), declarative `on` event triggers (`plurnk.*` and `mcp.*`), unified attenuated session principal authority, and cold `FunctionalityAdapter.coldOutcomes` projections preserving dormant residency state (#693, #698, #700).
  - **Workspace `/entries` CAS, Lazy SEP-2640 MCP Skills & Peer-MCP RENO:** Add conditional `ETag` / `If-Match` workspace `/entries` CAS (`workspace:///` and `session://<name>/`), `workspace/entry-changed` and cold `session/replied` Watch parity, reply media attachments, declarative `PLURNK_MCP_<alias>_SKILLS` with lazy on-demand SEP-2640 skill asset materialization, peer-MCP RENO normalization (`<server>.<verb>` and 1-tool `## Summary` parameter signature projection), `done` RENO `text` + `data` preservation, `@agentclientprotocol/sdk` `^2.16.0` (`schema-v2.0.0-beta.9` Token Usage RFD `token_usage` and `usage_update.cumulativeUsage`), and `@earendil-works/pi-ai` `1.11.0` `schema_enforcement_failed` structured-output retries (#692, #695, #696, #698, #699, #702, #703, #704).

### Patch Changes

- Updated dependencies
- Updated dependencies [4f5f549]
  - @plurnk/plurnk-contracts@14.1.0
  - @plurnk/plurnk-meta@14.1.0

## 14.0.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.0.0
  - @plurnk/plurnk-schemes@14.0.0
  - @plurnk/plurnk-execs@14.0.0
  - @plurnk/plurnk-meta@14.0.0
  - @plurnk/plurnk-modules@14.0.0

## 13.0.0

### Patch Changes

- @plurnk/plurnk-contracts@13.0.0
  - @plurnk/plurnk-execs@13.0.0
  - @plurnk/plurnk-meta@13.0.0
  - @plurnk/plurnk-modules@13.0.0
  - @plurnk/plurnk-schemes@13.0.0

## 5.6.2

### Patch Changes

- Preserve bounded, secret-redacted `ProblemDetails.diagnostic` observations when MCP server preparation fails before `ServerConnection` construction (such as unset `${VAR}` references) (#1705, #1706).

## 5.6.1

### Patch Changes

- Overhaul model-facing reference documentation under `MODEL_DOC_STYLE.md` (`#1701`) and ship package-level `MIT` `LICENSE` files (`#1693`).

## 5.6.0

### Minor Changes

- Add Stage 1 `$XDG_CONFIG_HOME/plurnk/conf.d/*.{conf,env}` drop-ins, `mcp.d/*.json` drop-ins beneath `mcp.json`, opt-in `system` vendor roots (`$XDG_CONFIG_DIRS`), and `PLURNK_SERVICE_EXEC_ENV_INCLUDE` (`#1685`), add `*_API_KEY_FILE` credential indirection, `StartedModule.reload()`, and `SIGHUP` Watch broadcasts (`#1682`), add `ServiceUsageStatus`, `service.usage.status`, and offline `plurnk-service usage` (`#1683`), add capability-checked heterogeneous route chains and failover (`#1684`), add host-only schedule recurrence and count caps (`#1678`) and workspace host-effect burst circuit breakers (`#1671`), and stop auto-vivifying uncreated workspaces on `_plurnk/action` (`404 workspace-not-found`, `#1676`).

### Patch Changes

- Eradicate `404` and state/policy recovery bloviation (`FILE_MISS_RECOVERY`), tier-match parser working forms (`mcp(...)` vs `<server>.<tool>(...)`), separate `Notice.directive` from `Notice.message`, and eliminate `title` + `detail` stuttering (`#1690`), classify deterministic provider/skill/HTTP permafails (`retryable: false`) and strip internal operator recovery mechanics and host paths from model-facing diagnostics (`#1675`), and refresh `@opencode-ai/models` (`0.0.158`), `glob` (`^15.0.2`), and `music-metadata` (`^13.1.0`) (`#1677`, `#1680`).
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @plurnk/plurnk-contracts@12.3.0

## 5.5.0

### Minor Changes

- 859fd44: Add dial-time `createPublicLookup` DNS-rebinding protection, `HTTPS_ONLY`
  scheme guards (`PLURNK_SCHEMES_HTTP_HTTPS_ONLY`, `PLURNK_MCP_HTTPS_ONLY`),
  streaming response and WebSocket frame bounds
  (`PLURNK_SCHEMES_HTTP_MAX_RESPONSE_BYTES`, `PLURNK_MCP_MAX_RESPONSE_BYTES`),
  outbound HTTP/WS timeouts and concurrency caps
  (`PLURNK_SCHEMES_HTTP_MAX_CONCURRENT`), `PLURNK_MCP_HOSTS`, and `ConfigPolicy`
  host-confinement floors (#1668).

### Patch Changes

- af9c5f0: Export browser-safe IEC storage formatters (`formatBytes`, `parseStorageSummary`,
  `formatStorageStatusReport`, `formatStorageReclaimReport`), MCP resource URI
  helpers (`buildMcpResourceUri`, `resourcePath`), and parameter-stripping MIME
  taxonomy / media suffix helpers (`classifyMimetype`, `extensionForMimetype`,
  `mimetypeForExtension`) from `@plurnk/plurnk-contracts`, export streaming
  `AF_UNIX` `createUnixSocketFetch` from `@plurnk/plurnk-contracts/port`, and
  align default `PLURNK_SCHEMES_HTTP_USER_AGENT` to
  `"Plurnk/1.0 (+https://plurnk.xyz)"` (#1670).
- Updated dependencies [4a0b9b4]
- Updated dependencies [af9c5f0]
- Updated dependencies [fafbd4d]
- Updated dependencies [859fd44]
  - @plurnk/plurnk-contracts@12.2.0
  - @plurnk/plurnk-meta@4.3.0

## 5.4.0

### Minor Changes

- 84d7397: Support optional client-only `secrets` on `service.mcp.{add,replace}` and
  `workspace.mcp.{add,replace}` staged into initial connection preparation before
  committing to `SecretStore`, eliminating cold-preparation `502` failures when
  adding `${SECRET}`-parameterized MCP servers while keeping `secrets` excluded
  from `McpServerDefinition`, SQLite, and model-originated `plurnk.mcp`
  operations (#1661).

### Patch Changes

- 8c3ed2e: Align operator and integrator documentation across `INSTALL.md` and package
  READMEs with the runtime-neutral `v11` ACP/Watch/OAuth client SDKs,
  `service.<family>` Functionality overlays, per-server encrypted MCP secrets, and
  live encrypted `plurnk-service config set <KEY>` secret storage (#1660).
- 58f5507: Decompose >1,500-LOC orchestrator modules (`plurnk-mcp` `Module.ts`,
  `plurnk-acp` `actions.ts`, and `plurnk-core` `Daemon.ts`, `service.ts`,
  `Dispatcher.ts`, and `Exec.ts`) into cycle-free domain collaborators (#1662).
- b6d5ab6: Abort in-flight Streamable HTTP `/mcp` exchanges when a client closes its TCP
  write side (`FIN` under Node `http.Server` `allowHalfOpen`) before response
  headers are sent, and flush graceful `subscriptions/listen` completion frames
  on `McpServerModule.close()` before terminating remaining exchanges (#1657).
- Updated dependencies [7c06ba3]
- Updated dependencies [8c3ed2e]
  - @plurnk/plurnk-contracts@12.1.0

## 5.3.0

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
- 17b3518: Add producer-owned Passive Streams (`stream.append`, `stream.close`, continuous
  MCP resource watches, and coalesced `{§env-delta}` updates), retire the static
  SQLite content length ceiling, and replace single-cell stream buffers with
  line-segmented SQLite forever streams (`entry_channel_segments`) with FIFO head
  rotation (#1634).

### Patch Changes

- Updated dependencies [be6b390]
- Updated dependencies [5ca1f2b]
- Updated dependencies [bca4b01]
- Updated dependencies [17b3518]
- Updated dependencies [ea75954]
- Updated dependencies [d6ecb57]
  - @plurnk/plurnk-contracts@12.0.0
  - @plurnk/plurnk-meta@4.2.0
  - @plurnk/plurnk-parser@6.2.0
  - @plurnk/plurnk-schemes@4.0.0

## 5.2.1

### Patch Changes

- Trim duplicate `{}` summary prose and align `mcp.md` with affirmative mechanism phrasing (#1611).

## 5.2.0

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
- Consume `log/entry` over `ApplicationPort.subscribeToRuntimeStream` in
  `McpServerModule` and `OpenWorkCoordinator` so full journal rows stay off the
  exterior `GET /notifications` Watch ring buffer (#1601).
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

### Patch Changes

- 9d04649: Bound transient in-memory caches and reclaim memory on workspace cooling and
  retention sweeps: evict `MembershipMaterialization` settled-stat caches and run
  `PRAGMA shrink_memory` in `WorkspaceResidency` and `Retention`, LRU-bound
  cold-workspace persona reads and `llms.txt` origin attempts, evict archived or
  empty workspaces from `Scheduler` RAM, clean up `#configurationNotices` on MCP
  teardown, switch `_search-exclusion` to a single-entry cache, and add a
  repeatable `npm run bench:memory` footprint benchmark (#1579).
- 91be321: Decouple `@plurnk/plurnk-mimetypes/runtime` from eager structural query
  toolkits (`json-p3`, `@xmldom/xmldom`, `xpath`), lazy-load `@plurnk/plurnk-digest`
  and `EvidenceReader` in daemon/CLI share paths, lazy-load `OidcVerifier` (`jose`)
  in `@plurnk/plurnk-auth`, and defer `@modelcontextprotocol/client` / `server` /
  `core` inside `@plurnk/plurnk-mcp` until MCP connections or `/mcp` requests
  actually run (#1578).
- Updated dependencies [eb0293a]
- Updated dependencies [12055f7]
- Updated dependencies [9319f97]
- Updated dependencies [1f24586]
- Updated dependencies [3d53337]
  - @plurnk/plurnk-contracts@11.0.0
  - @plurnk/plurnk-parser@6.1.0

## 5.1.0

### Minor Changes

- f4c6ae9: Enforce operator MCP workspace transport allowlist, public-URL SSRF guard for
  workspace MCP and direct HTTP/WS transports, and publish MCP policy via ACP
  (#1564).

### Patch Changes

- 9de7a79: Settle model `authorization-required` Functionality mutations immediately with
  their `202` JSON handoff body (terminal `200` execution status), preserve
  in-flight dynamic-loopback MCP OAuth pending attempts across unchanged
  re-enable, surface bounded secret-redacted `diagnostic` details on
  `oauth-callback-invalid` Problems (#1571), and reject non-boolean `enabled` and
  non-`true` `remove` control flags with field-specific `400 arguments-invalid`
  diagnostics (#1572).
- Updated dependencies [da974aa]
- Updated dependencies [f4c6ae9]
- Updated dependencies [8032dbd]
- Updated dependencies [11b9e32]
- Updated dependencies [4563cf3]
  - @plurnk/plurnk-contracts@10.1.0
  - @plurnk/plurnk-meta@4.1.0

## 5.0.0

### Major Changes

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
- 13a6974: Unify exterior actor attribution across `SEND`, `/acp`, and `/mcp`, erase
  `plurnk-acp`'s per-subject `isNamedPrincipalPeer` wire filtering so every
  admitted ACP peer receives the full unfiltered ACP v2 stream and `openMessages`
  visibility, and rename `_meta.plurnk.voice` / `voices` to `actor` / `actors`
  (#1548).
- 13b5960: Harden OAuth `requested_subject`, bounded RFC 7591 registration, and session
  logout; fix `/mcp` resource errors, binary blobs, `ProposalPolicy` checks,
  `2025-06-18` client interop, and CORS; fix `/acp` reverse-proxy origins,
  `/entry` binary streaming, and `/notifications` `resync` cursors; and thread
  `ExecStatement.env` structurally (#1532).

### Patch Changes

- d5c9190: Normalize all wire and ApplicationPort projections to camelCase (`LogEntryWire`,
  `ApplicationStream`, `ApplicationSessionProjection`, `listWorkspaces`, and
  `session.loops` `{ opening, continued, lifecycle, source }`), drop redundant
  dual wire keys on `session/list`, `workspace.create`, and `workspace.attach`,
  and rename the child-model config option, port methods, notification field, and
  SQLite v29 schema column to `child` / `childModel` / `child_model_route_id`
  (#1559).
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
  - @plurnk/plurnk-meta@4.0.0
  - @plurnk/plurnk-parser@6.0.0
  - @plurnk/plurnk-execs@5.0.0

## 4.0.0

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

- Updated dependencies
- Updated dependencies
  - @plurnk/plurnk-contracts@9.0.0
  - @plurnk/plurnk-parser@5.1.0
  - @plurnk/plurnk-meta@3.0.0

## 3.5.0

### Minor Changes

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

- Updated dependencies [2be0585]
- Updated dependencies [d0e6618]
  - @plurnk/plurnk-contracts@8.0.0
  - @plurnk/plurnk-parser@5.0.0
  - @plurnk/plurnk-meta@2.3.0

## 3.4.0

### Minor Changes

- Canonicalize Heredoc Code Mode (`<<<EOF`) across parser, serializer, teaching, and contracts, unify operation payloads on `{ text }` while retiring stream `metadata` and `lifetime` fields, remove `PLURNK_SERVICE_PROMPT_PREVIEW` and `PLURNK_SERVICE_LOG_BUDGET_SUMMARY`, add OAuth 2.1 `requested_subject` token exchange and principal-scoped ACP v2 live streams, emit ACP v2 `_plurnk_telemetry`, windowed session resume, multi-select `question` options, and paginated `log.list` / `log.read` (`openOnly`, `sender`, `recipient`, `offset`), extract EXIF headers in `@plurnk/plurnk-mimetypes-image`, and lower the packet token floor to `~2,948` (#1412 #1419 #1420 #1421 #1422 #1423 #1424 #1425 #1426 #1427 #1428 #1429 #1430 #1431 #1432 #1433 #1434 #1435 #1436 #1437 #1438 #1439).
  
  ### Operator Migration Guide (5.x to 6.0.0)
  
  - **Upgrade client and daemon together:** Upgrade `@plurnk/plurnk` and `@plurnk/plurnk-service` to `6.0.0`.
  - **SQLite Schema Migrations (`015`–`018`, `{§db-migrations}`):** Chapters `015_session_message_keys.sql` (`session_messages` composite foreign keys and cascade deletes), `016_drop_unused_columns.sql` (retiring unused `streams.metadata`, `streams.lifetime`, `sessions.CompactionSummary`, `sessions.CompactionThroughLoop`, and `turns.parse_advisory` columns), `017_pending_derivation_indexes.sql` (partial indexes for incremental `SearchIndex.maintain`), and `018_content_dedup_payloads.sql` (interning `turn_sources` and `log_entries` payloads into `contents`) run automatically in place on any database at or above the `5.0.0` support floor (`user_version >= 11`).
  - **Removed Configuration Knobs (`{§configuration-panel}`):** `PLURNK_SERVICE_PROMPT_PREVIEW` and `PLURNK_SERVICE_LOG_BUDGET_SUMMARY` are retired; remove them from `.env` files if present.
  - **Model-Facing Heredoc Syntax (`{§code-grammar}`):** Canonical Code Mode emits `await`-free `<service>.<tool>({ ... })` calls with `<<<EOF` heredoc delimiters for multiline values, and `note`, `send`, `work`, `fork`, `done`, `fail`, and `kill` carry their body in `text`.

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@7.4.0
  - @plurnk/plurnk-parser@4.5.0

## 3.3.5

### Patch Changes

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
- Updated dependencies
  - @plurnk/plurnk-contracts@7.3.0
  - @plurnk/plurnk-meta@2.2.0

## 3.3.4

### Patch Changes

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
- Updated dependencies [4c9309c]
  - @plurnk/plurnk-contracts@7.2.0

## 3.3.3

### Patch Changes

- Add `plurnk-service config show [--json]` with per-knob source attribution, secret redaction, and live daemon lock status, serve unauthenticated `/health` and `/healthz` readiness probes, mount `skill://plurnk/plurnk.service` and `skill://plurnk/plurnk.nginx.conf` for model self-orientation, and tolerate redundant matching `"name"` properties while isolating invalid entries in standalone `mcp.json` (`#1362`).

## 3.3.2

### Patch Changes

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
- Updated dependencies [39a8617]
  - @plurnk/plurnk-contracts@7.0.0

## 3.3.1

### Patch Changes

- c30873c: Pull external runtime and protocol dependencies across the platform
  constellation to their latest stable releases, including
  `@modelcontextprotocol/client` and `@modelcontextprotocol/core` `2.4.0`,
  `json-p3` `^3.0.1`, `ai` `7.0.152` and its `@ai-sdk/*` providers,
  `eventsource-parser` `^4.1.2`, `linkedom` `^0.18.14`, `marked` `^18.1.1`,
  `music-metadata` `^12.2.3`, and `zod` `^4.6.7` (#1227).
- 2b882f9: Surface required multi-value `enum` unions, one-level structured object/array
  shapes, and bounded optional property signatures (`name?: type`) in tool
  invocation asides and blank-invocation recovery fences, include the tool's
  working invocation fence in `invalid-tool-arguments` and `tool-reported-error`
  recovery, hold model Functionality mutations at the workspace boundary across
  `authorization-required` sign-in, and conclude loops when a turn pairs a reply
  `SEND` with `WAIT` and no live work remains ({§executor-input-schema-preview},
  {§executor-blank-invocation}, {§problems-mcp}, {§functionality-model-mutation},
  {§oauth-continuation}, {§wait-obligation-matrix}) (#1228).

## 3.3.0

### Minor Changes

- b8ec13b: An enabled server that cannot run keeps its alias, registered out of service;
  a call to it is refused with the state that keeps it from running
  ({§mcp-unavailable-runtime}). A request refused for want of a sign-in — a tool
  call, a resource or prompt read, or a completion — on a URL-only or interactive
  OAuth definition fails `401 authorization-required` and republishes its alias
  awaiting a sign-in ({§mcp-request-unauthorized}).
- a7ccdf9: `list` shows the grant an active alias presents as its `detail.grant`: the
  issuer its tokens came from, the scope its authorization server stated, and
  whether it refreshes; never a token ({§oauth-grant}).
- 8e07dc6: An accepted interactive sign-in outlives its connection: each later connection
  for its alias with the same definition presents and refreshes it, after
  workspace cooling, an enable, or disable then enable ({§oauth-grant}). A
  connection carrying a grant starts a sign-in only at a redirect its definition
  configures.
- 50fbe81: An interactive `McpOAuth` definition may name the `issuer` its sign-in binds
  to, where discovery starts, and `authorizationParams` added to the
  authorization request, such as `access_type=offline` ({§mcp-oauth},
  {§oauth-issuer}). `oauth.begin` for an alias awaiting a sign-in after a refused
  request starts the authorization on a connection its server never challenges
  ({§oauth-begin-unchallenged}).

### Patch Changes

- 77ba31d: A completion's parameters are read through the protocol's own schema
  (`@modelcontextprotocol/core`, now a dependency); a malformed request is
  refused with the schema's issues.
- 041d30e: The `mcp` page teaches that a sign-in takes effect between turns: in the turn
  it completes, `list` still reports `authorization-required` and a call to the
  server is refused ({§oauth-continuation}).
- Updated dependencies [cfa2be9]
- Updated dependencies [ff99f76]
- Updated dependencies [a8200fb]
- Updated dependencies [65da58e]
- Updated dependencies [d2dcf47]
- Updated dependencies [d679cc5]
- Updated dependencies [25aadcf]
- Updated dependencies [cc3e9cb]
- Updated dependencies [f7e3b0e]
- Updated dependencies [558c0db]
- Updated dependencies [0cee49c]
- Updated dependencies [878d630]
- Updated dependencies [c3922c2]
- Updated dependencies [dd52a9b]
- Updated dependencies [50fbe81]
- Updated dependencies [4e4cb32]
- Updated dependencies [06d4a8d]
- Updated dependencies [39f234e]
- Updated dependencies [de4fc63]
- Updated dependencies [de9ce8f]
- Updated dependencies [f3cd7de]
- Updated dependencies [4a048a8]
- Updated dependencies [2e5b2c1]
  - @plurnk/plurnk-contracts@6.0.0

## 3.2.1

### Patch Changes

- f320b9b: `FunctionalityPrepared` gains a required synchronous `publish()` returning an
  undo. Candidate state goes live there, inside the coordinator's registry
  commit, with no I/O; `commit()` is post-publication settlement; `abort()`
  discards an unpublished candidate. The coordinator composes the adapter's undo
  with its own view rollback. MCP consumes a pending OAuth candidate at publish,
  so a callback replayed after publication is `404 oauth-not-pending` with no
  window (#1155).
- Updated dependencies [f320b9b]
- Updated dependencies [a619ed6]
- Updated dependencies [acffc4f]
- Updated dependencies [dc0808c]
  - @plurnk/plurnk-contracts@5.0.0

## 3.2.0

- Prepare configured MCP servers concurrently and expose each alias in flight.
- Honor host cancellation during preparation and join cleanup on shutdown without
  publishing cancellation as an unavailable server. Real failures remain visible.
- Uses contracts/modules/execs 4.0.

## 3.1.0

### Minor Changes

- ee4c585: A tool whose `x-mcp-header` declarations break SEP-2243 is never called: the
  definition is scanned before either request leg, Tasks or direct, and an
  invalid declaration refuses the call with `tool-header-invalid` naming the tool
  and the declaration, with no request sent. `number` is no longer a permitted
  header type, and a declaration under `items`, `additionalProperties`, a
  combinator, a conditional or `$defs` invalidates the definition. The
  conformance referee moves to `0.2.0-alpha.12`.

### Patch Changes

- Updated dependencies [157cf8f]
- Updated dependencies [a8df72c]
  - @plurnk/plurnk-contracts@3.3.0

## 3.0.1

### Patch Changes

- 0b7f8b1: Add shared named definition replacement, retaining enabledness and preserving
  the previous publication on refusal. Use it for repeated environment EDITs
  and explicit child environment overrides, and reject fresh skill preparation
  failures when their definitions change. Carry attempt-local admission data
  through preparation without changing live state; schedule replacements and
  retries affect timers and held delivery failures only after publication.
- fc84b9a: Clarify ambient credential exclusion versus explicit MCP launch bindings through
  the existing approval path. Correct reserved-environment diagnostics and reference
  documentation without changing credential admission or adding configuration.
- f951f40: Report elapsed preparation time, the configured timeout, and bounded, redacted
  SDK diagnostics and session stderr when an MCP server is unavailable. The
  published Problem remains visible through the existing server list.
- 7163937: Document existing failure codes omitted from the owning specifications. Runtime
  behavior and failure identities are unchanged.
- Updated dependencies [960777f]
- Updated dependencies [f383d7d]
- Updated dependencies [0b7f8b1]
- Updated dependencies [42058d0]
- Updated dependencies [c8b3bb9]
  - @plurnk/plurnk-contracts@3.2.0

## 3.0.0

### Major Changes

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

- 06960fc: Diagnostics across the stack say what happened, never why. A refusal names what
  was read, what was done with it and where, and recovers with the construct's
  working form; rebuilt scopes, suggested operations, presumed causes and
  migration hints for retired forms are gone.
- 8d9fb11: Model-facing documents describe a proposal as reviewed by the worker's owner
  unless `PLURNK_SERVICE_PROPOSALS` accepts or rejects it.
- 503ea87: A `PLURNK_*` key the operator's configuration file sets and no installed package
  declares is named at startup and by `config check`; nothing is refused.
  Each package panel declares the key families it reads by computed name, such as
  `# PLURNK_MCP_<alias>=<definition>`.
- 85bcf56: Bind worker approvals to durable owners, inherited by child workers. Client
  attachments declare their supported interaction tools; reconnecting owners can
  resume pending approvals. Explicit control attachment may claim runtime-owned
  work but does not silently transfer another client's ownership.
  
  Replace per-loop proposal and attendance policy with server approval settings
  and owner capabilities. A2A contexts now descend from `PLURNK_A2A_PARENT_WORKER`
  (default `_plurnk`); `PLURNK_A2A_PROPOSALS` is retired. Schedule definitions no
  longer accept loop policy. Existing databases upgrade in place.
- Updated dependencies [8d9fb11]
- Updated dependencies [85bcf56]
- Updated dependencies [85bcf56]
- Updated dependencies [06960fc]
- Updated dependencies [69f3ffe]
- Updated dependencies [8d9fb11]
- Updated dependencies [8d9fb11]
- Updated dependencies [4153042]
- Updated dependencies [6c33cec]
- Updated dependencies [06960fc]
- Updated dependencies [f1bbc46]
- Updated dependencies [85bcf56]
- Updated dependencies [503ea87]
- Updated dependencies [85bcf56]
  - @plurnk/plurnk-contracts@3.0.1
  - @plurnk/plurnk-modules@3.0.0
  - @plurnk/plurnk-schemes@3.0.0
  - @plurnk/plurnk-execs@3.0.0

## 2.0.0

### Major Changes

- Establish the coordinated 2.0 baseline and independent package versioning. From
  this release onward, each package follows its own SemVer contract; compatible
  unchanged dependencies no longer force synchronized releases. Library and
  extension dependencies declare compatible ranges, while the service records its
  assembled dependency selection. Exact tested compositions accompany releases.

### Patch Changes

- Use the OAuth issuer-binding security fix in MCP SDK 2.2.0.
- Updated dependencies
  - @plurnk/plurnk-meta@2.0.0
  - @plurnk/plurnk-contracts@2.0.0
  - @plurnk/plurnk-modules@2.0.0
  - @plurnk/plurnk-agent-plugins@2.0.0
  - @plurnk/plurnk-schemes@2.0.0
  - @plurnk/plurnk-execs@2.0.0
