# @plurnk/plurnk-auth

## 14.12.1

No changes in this release.

## 14.12.0

### Patch Changes

- Updated dependencies
- Updated dependencies [9d21f2e]
- Updated dependencies [36e616a]
- Updated dependencies [30a59f5]
- Updated dependencies [b9ab62b]
  - @plurnk/plurnk-contracts@14.12.0
  - @plurnk/plurnk-meta@14.12.0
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
  - @plurnk/plurnk-meta@14.11.0

## 14.10.0

### Patch Changes

- Updated dependencies [a89237a]
  - @plurnk/plurnk-client-kit@14.10.0
  - @plurnk/plurnk-contracts@14.10.0
  - @plurnk/plurnk-meta@14.10.0

## 14.9.1

No changes in this release.

## 14.9.0

### Patch Changes

- Updated dependencies [5774e11]
  - @plurnk/plurnk-contracts@14.9.0
  - @plurnk/plurnk-client-kit@14.9.0
  - @plurnk/plurnk-meta@14.9.0

## 14.8.0

### Patch Changes

- Updated dependencies [f0bd571]
  - @plurnk/plurnk-client-kit@14.8.0
  - @plurnk/plurnk-contracts@14.8.0
  - @plurnk/plurnk-meta@14.8.0

## 14.7.1

No changes in this release.

## 14.7.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-client-kit@14.7.0
  - @plurnk/plurnk-contracts@14.7.0
  - @plurnk/plurnk-meta@14.7.0

## 14.6.0

### Patch Changes

- Updated dependencies [6ded04e]
  - @plurnk/plurnk-contracts@14.6.0
  - @plurnk/plurnk-client-kit@14.6.0
  - @plurnk/plurnk-meta@14.6.0

## 14.5.0

### Patch Changes

- Updated dependencies [6678527]
- Updated dependencies [4cf45ec]
  - @plurnk/plurnk-contracts@14.5.0
  - @plurnk/plurnk-client-kit@14.5.0
  - @plurnk/plurnk-meta@14.5.0

## 14.4.0

### Patch Changes

- Updated dependencies [5108631]
- Updated dependencies [d67ddc6]
  - @plurnk/plurnk-contracts@14.4.0
  - @plurnk/plurnk-client-kit@14.4.0
  - @plurnk/plurnk-meta@14.4.0

## 14.3.0

### Patch Changes

- Updated dependencies [c6f79ac]
- Updated dependencies
  - @plurnk/plurnk-contracts@14.3.0
  - @plurnk/plurnk-client-kit@14.3.0
  - @plurnk/plurnk-meta@14.3.0

## 14.2.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.2.0
  - @plurnk/plurnk-client-kit@14.2.0
  - @plurnk/plurnk-meta@14.2.0

## 14.1.0

### Minor Changes

- - **Agentic Operating Environment Tenancy, SCIM 2.0 Actors & Local Operator WAG:** Add 3-role tenancy isolation (`workspace`, `actor`, `steward`), monotonic session capability-scope ceilings (`sessions_capability_scope_monotonic`, SQLite migration `042`), SCIM 2.0 actor profile claims and `mergeScimActorProfile`, causal `targetActor` gate isolation, embedded `PlurnkActorSession` / application SDK helpers, and IdP-free local operator WAG token assertions (#687, #688, #691, #695, #697, #698, #699, #700).
  - **Unified RFC 5545 / RFC 8984 Obligations, Event Triggers & Cold Outcomes:** Extend `schedule` with RFC 5545 `VALUE=DATE` / bare `DTSTART` calendar rules (`@plurnk/plurnk-schedule/rules` and `scheduleEnvDefaults`), RFC 8984 Task obligations (`review`/`done`/`fail`/`due` transitions), declarative `on` event triggers (`plurnk.*` and `mcp.*`), unified attenuated session principal authority, and cold `FunctionalityAdapter.coldOutcomes` projections preserving dormant residency state (#693, #698, #700).
  - **Workspace `/entries` CAS, Lazy SEP-2640 MCP Skills & Peer-MCP RENO:** Add conditional `ETag` / `If-Match` workspace `/entries` CAS (`workspace:///` and `session://<name>/`), `workspace/entry-changed` and cold `session/replied` Watch parity, reply media attachments, declarative `PLURNK_MCP_<alias>_SKILLS` with lazy on-demand SEP-2640 skill asset materialization, peer-MCP RENO normalization (`<server>.<verb>` and 1-tool `## Summary` parameter signature projection), `done` RENO `text` + `data` preservation, `@agentclientprotocol/sdk` `^2.16.0` (`schema-v2.0.0-beta.9` Token Usage RFD `token_usage` and `usage_update.cumulativeUsage`), and `@earendil-works/pi-ai` `1.11.0` `schema_enforcement_failed` structured-output retries (#692, #695, #696, #698, #699, #702, #703, #704).

### Patch Changes

- Updated dependencies
- Updated dependencies [4f5f549]
  - @plurnk/plurnk-client-kit@14.1.0
  - @plurnk/plurnk-contracts@14.1.0
  - @plurnk/plurnk-meta@14.1.0

## 14.0.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.0.0
  - @plurnk/plurnk-client-kit@14.0.0
  - @plurnk/plurnk-meta@14.0.0
  - @plurnk/plurnk-modules@14.0.0

## 13.0.0

### Patch Changes

- @plurnk/plurnk-contracts@13.0.0
  - @plurnk/plurnk-meta@13.0.0
  - @plurnk/plurnk-modules@13.0.0

## 2.2.3

### Patch Changes

- Upgrade runtime dependencies to registry latest: `@agentclientprotocol/sdk` (`^2.13.2`), `jose` (`^6.3.1`), `marked` (`^18.4.1`), and `@opencode-ai/models` (`^0.0.159`) (#1703, #1704).

## 2.2.2

### Patch Changes

- Bump `jose` to `^6.3.0` (#1665).
- Updated dependencies [7c06ba3]
- Updated dependencies [8c3ed2e]
  - @plurnk/plurnk-contracts@12.1.0

## 2.2.1

### Patch Changes

- Updated dependencies [be6b390]
- Updated dependencies [5ca1f2b]
- Updated dependencies [bca4b01]
- Updated dependencies [17b3518]
- Updated dependencies [ea75954]
  - @plurnk/plurnk-contracts@12.0.0
  - @plurnk/plurnk-meta@4.2.0

## 2.2.0

### Minor Changes

- 12055f7: Separate exterior actor durable identity (`id` / OIDC `sub`) from human
  presentation (`handle`, optional `name`) across OIDC claim extraction,
  `_meta.plurnk.actor` and client `plurnk.send`, `message://<session>/<handle>_<seq>`
  key allocation, model packet rows (`## Log` and `## Open Work`), `LogEntryWire`
  `repliedToActors`, and symmetric `actorProfile` / `actorProfiles` metadata on
  ACP incoming and reply `session/update` events (#1586, #1600).

### Patch Changes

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

## 2.1.0

### Minor Changes

- da974aa: Add `PLURNK_AUTH_DELEGATES` and `canDelegateActor` bearer claim support so
  authenticated bridges can attribute non-default exterior `_meta.plurnk.actor`
  speakers while keeping ordinary users pinned to their JWT `sub` (#1566).

### Patch Changes

- Updated dependencies [da974aa]
- Updated dependencies [f4c6ae9]
- Updated dependencies [8032dbd]
- Updated dependencies [11b9e32]
- Updated dependencies [4563cf3]
  - @plurnk/plurnk-contracts@10.1.0
  - @plurnk/plurnk-meta@4.1.0

## 2.0.0

### Major Changes

- fedefcf: Default the `:1066` loopback listener to zero-password access with browser
  same-origin CSRF and loopback DNS-rebinding defenses (`admitBrowserOrigin`),
  retire the in-daemon OAuth 2.1 server, password hashing, and host
  `secret`/`credentials` files, and repurpose `@plurnk/plurnk-auth` into an
  optional `jose`-backed external OIDC / OAuth 2.1 resource server
  (`PLURNK_AUTH_ISSUER`, `PLURNK_AUTH_CLIENT_ID`, `PLURNK_AUTH_AUDIENCE`,
  `PLURNK_AUTH_CALLBACK`, `PLURNK_AUTH_SCOPES`, `PLURNK_AUTH_USERS`) serving
  RFC 9728 `/.well-known/oauth-protected-resource` (#1547).

### Patch Changes

- 13b5960: Harden OAuth `requested_subject`, bounded RFC 7591 registration, and session
  logout; fix `/mcp` resource errors, binary blobs, `ProposalPolicy` checks,
  `2025-06-18` client interop, and CORS; fix `/acp` reverse-proxy origins,
  `/entry` binary streaming, and `/notifications` `resync` cursors; and thread
  `ExecStatement.env` structurally (#1532).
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

## 1.1.2

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @plurnk/plurnk-contracts@9.0.0
  - @plurnk/plurnk-meta@3.0.0

## 1.1.1

### Patch Changes

- Updated dependencies [2be0585]
- Updated dependencies [d0e6618]
  - @plurnk/plurnk-contracts@8.0.0
  - @plurnk/plurnk-meta@2.3.0

## 1.1.0

### Minor Changes

- Canonicalize Heredoc Code Mode (`<<<EOF`) across parser, serializer, teaching, and contracts, unify operation payloads on `{ text }` while retiring stream `metadata` and `lifetime` fields, remove `PLURNK_SERVICE_PROMPT_PREVIEW` and `PLURNK_SERVICE_LOG_BUDGET_SUMMARY`, add `PLURNK_AUTH_CODE_TTL_SEC`, OAuth 2.1 `requested_subject` token exchange, and principal-scoped ACP v2 live streams, emit ACP v2 `_plurnk_telemetry`, windowed session resume, multi-select `question` options, and paginated `log.list` / `log.read` (`openOnly`, `sender`, `recipient`, `offset`), extract EXIF headers in `@plurnk/plurnk-mimetypes-image`, and lower the packet token floor to `~2,948` (#1412 #1419 #1420 #1421 #1422 #1423 #1424 #1425 #1426 #1427 #1428 #1429 #1430 #1431 #1432 #1433 #1434 #1435 #1436 #1437 #1438 #1439 #1441).
  
  ### Operator Migration Guide (5.x to 6.0.0)
  
  - **Upgrade client and daemon together:** Upgrade `@plurnk/plurnk` and `@plurnk/plurnk-service` to `6.0.0`.
  - **SQLite Schema Migrations (`015`–`018`, `{§db-migrations}`):** Chapters `015_session_message_keys.sql` (`session_messages` composite foreign keys and cascade deletes), `016_drop_unused_columns.sql` (retiring unused `streams.metadata`, `streams.lifetime`, `sessions.CompactionSummary`, `sessions.CompactionThroughLoop`, and `turns.parse_advisory` columns), `017_pending_derivation_indexes.sql` (partial indexes for incremental `SearchIndex.maintain`), and `018_content_dedup_payloads.sql` (interning `turn_sources` and `log_entries` payloads into `contents`) run automatically in place on any database at or above the `5.0.0` support floor (`user_version >= 11`).
  - **Removed Configuration Knobs (`{§configuration-panel}`):** `PLURNK_SERVICE_PROMPT_PREVIEW` and `PLURNK_SERVICE_LOG_BUDGET_SUMMARY` are retired; remove them from `.env` files if present.
  - **Model-Facing Heredoc Syntax (`{§code-grammar}`):** Canonical Code Mode emits `await`-free `<service>.<tool>({ ... })` calls with `<<<EOF` heredoc delimiters for multiline values, and `note`, `send`, `work`, `fork`, `done`, `fail`, and `kill` carry their body in `text`.

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@7.4.0

## 1.0.1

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
