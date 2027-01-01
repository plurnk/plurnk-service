# @plurnk/plurnk-models

## 14.12.1

No changes in this release.

## 14.12.0

No changes in this release.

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

No changes in this release.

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

No changes in this release.

## 14.5.0

No changes in this release.

## 14.4.0

No changes in this release.

## 14.3.0

No changes in this release.

## 14.2.0

### Minor Changes

- Add key-name-indifferent encrypted write-only `secret?: boolean` config writes at `workspace` and `service` scopes, workspace-scoped BYOK provider credentials/aliases/endpoints, and `PLURNK_PROVIDERS_PUBLIC_ONLY` / `PLURNK_PROVIDERS_HTTPS_ONLY` outbound SSRF confinement (#716); add `workspace.files.mkdir` (`_plurnk/workspace/files/mkdir`) and `kind: "dir"` empty-folder projection across rooted and headless workspaces (#718); prevent `PlurnkActorSession` background prompt auto-reconnect after mid-flight transport disconnect (#714); wire downstream Homebrew/Arch distribution updates and zero-secret GitHub Actions verification into release finalization and CI (#708, #709, #717); and update `@plurnk/plurnk-web` (`^14.1.0`), `@opencode-ai/models` (`^0.0.174`), `glob` (`^15.0.10`), and `minimatch` (`^11.0.22`) (#706, #717, #719).

## 14.1.0

### Patch Changes

- 4390383: Include the single-line compact `ToolInputSchema.asideNote` parameter signature
  in single-tool runtime `## Summary` witnesses so Turn-0 `find(mcp:///*.md)`
  rows expose optional parameters on 1-tool MCP servers such as Plurnk `/mcp`
  `send`, and update `marked` (`^18.4.4`) and `@opencode-ai/models` (`^0.0.173`)
  (#703).

## 14.0.0

No changes in this release.

## 13.0.0

No changes in this release.

## 4.2.2

### Patch Changes

- Upgrade runtime dependencies to registry latest: `@agentclientprotocol/sdk` (`^2.13.2`), `jose` (`^6.3.1`), `marked` (`^18.4.1`), and `@opencode-ai/models` (`^0.0.159`) (#1703, #1704).

## 4.2.1

### Patch Changes

- Eradicate `404` and state/policy recovery bloviation (`FILE_MISS_RECOVERY`), tier-match parser working forms (`mcp(...)` vs `<server>.<tool>(...)`), separate `Notice.directive` from `Notice.message`, and eliminate `title` + `detail` stuttering (`#1690`), classify deterministic provider/skill/HTTP permafails (`retryable: false`) and strip internal operator recovery mechanics and host paths from model-facing diagnostics (`#1675`), and refresh `@opencode-ai/models` (`0.0.158`), `glob` (`^15.0.2`), and `music-metadata` (`^13.1.0`) (`#1677`, `#1680`).

## 4.2.0

### Minor Changes

- a538bed: Add native `google-vertex` Gemini catalog and streaming transport support,
  normalize wire-reported `usage.cost`, `usage.estimated_cost`, and BYOK charges
  on `openai-compatible` and `llama-server` gateways, and preserve additive cache
  hits and omitted-zero cache/reasoning token details across Anthropic Messages,
  Bedrock Converse, OpenAI Responses, Google/Vertex, and `llama-server` (#1654).

## 4.1.1

### Patch Changes

- Refresh release-time Models.dev catalog snapshot with `@opencode-ai/models` `0.0.155` (#1656).

## 4.1.0

### Minor Changes

- 1f24586: Reset session reasoning effort to the target route's configured default on
  model switches without an explicit effort, decouple child-model effort from the
  parent session's effort, and expose catalog `cost` metadata alongside
  `minInputPer1M`, `maxInputPer1M`, and `sort` (`selector`, `cost-asc`,
  `cost-desc`, `context-desc`) filtering on `models.list` (#1587).
- 6811419: Store the Models.dev catalog in read-only SQLite via `@possumtech/sqlrite`
  (`catalog.db` and `$XDG_CACHE_HOME/plurnk/models.db`) instead of eager JSON
  snapshots, add indexed `listProviders()`, `listCatalogProviders()`, and
  `queryCatalog()`, and back model catalog discovery with SQLite queries (#1576).

### Patch Changes

- ee510ef: Adopt `@possumtech/sqlrite@^6.7.0` and add `PLURNK_SERVICE_SQLITE_WORKER`
  (#1583):
  
  - Add `PLURNK_SERVICE_SQLITE_WORKER=1` (`1` = default Worker-isolated SQLite
    writer; `0` = in-thread async facade with zero Worker V8 isolates, requiring
    `PLURNK_SERVICE_SQLITE_READERS=0`), validated offline in `config check` and
    on database open.
  - Simplify read-only catalog opening in `@plurnk/plurnk-models` using
    `sqlrite@6.7.0`'s native `readOnly: true` option without manual `SqlRiteCore`
    ownership handoff.
  - Document `PLURNK_SERVICE_SQLITE_WORKER=0` in `plurnk-core/SPEC.md` and
    `plurnk-core/INSTALL.md`, and honor it in `npm run bench:memory`.
- e00435b: Upgrade `@possumtech/sqlrite` to `^7.0.0` (strict named SQL parameter checks
  and typed `SqlRite.d.ts` parameter signatures) and `exifreader` to `^4.56.0`
  (#1584).
- 522a568: Generate `@possumtech/sqlrite` statement and parameter typings (`SqlRite.d.ts`)
  from SQL sources in `plurnk-models` and `plurnk-digest`, consolidate
  `scripts/sqlrite-types.mjs` across all three SQLite packages, and encapsulate
  `plurnk-models` SQLite access behind `CatalogStore` (#1585).

## 4.0.8

### Patch Changes

- 0df49a9: Update `@earendil-works/pi-ai` (1.6.1), `@opencode-ai/models` (0.0.146), and
  `music-metadata` (13.0.1) (#1562).

## 4.0.7

### Patch Changes

- Export shared `ResourceTrees` primitives from `@plurnk/plurnk-agent-skills` for
  persona and skill projection, refresh the bundled `@opencode-ai/models` catalog
  snapshot (`0.0.145`), and update runtime `xpath` (`^0.1.0`) and `marked`
  (`^18.3.0`) dependencies across the XML, HTML, and Markdown mimetype packages
  (#1559).

## 4.0.6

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

## 4.0.5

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

## 4.0.4

### Patch Changes

- dadd944: Bump `@opencode-ai/models` to `^0.0.135`.

## 4.0.3

### Patch Changes

- Canonicalize Heredoc Code Mode (`<<<EOF`) across parser, serializer, teaching, and contracts, unify operation payloads on `{ text }` while retiring stream `metadata` and `lifetime` fields, remove `PLURNK_SERVICE_PROMPT_PREVIEW` and `PLURNK_SERVICE_LOG_BUDGET_SUMMARY`, add OAuth 2.1 `requested_subject` token exchange and principal-scoped ACP v2 live streams, emit ACP v2 `_plurnk_telemetry`, windowed session resume, multi-select `question` options, and paginated `log.list` / `log.read` (`openOnly`, `sender`, `recipient`, `offset`), extract EXIF headers in `@plurnk/plurnk-mimetypes-image`, and lower the packet token floor to `~2,948` (#1412 #1419 #1420 #1421 #1422 #1423 #1424 #1425 #1426 #1427 #1428 #1429 #1430 #1431 #1432 #1433 #1434 #1435 #1436 #1437 #1438 #1439).
  
  ### Operator Migration Guide (5.x to 6.0.0)
  
  - **Upgrade client and daemon together:** Upgrade `@plurnk/plurnk` and `@plurnk/plurnk-service` to `6.0.0`.
  - **SQLite Schema Migrations (`015`–`018`, `{§db-migrations}`):** Chapters `015_session_message_keys.sql` (`session_messages` composite foreign keys and cascade deletes), `016_drop_unused_columns.sql` (retiring unused `streams.metadata`, `streams.lifetime`, `sessions.CompactionSummary`, `sessions.CompactionThroughLoop`, and `turns.parse_advisory` columns), `017_pending_derivation_indexes.sql` (partial indexes for incremental `SearchIndex.maintain`), and `018_content_dedup_payloads.sql` (interning `turn_sources` and `log_entries` payloads into `contents`) run automatically in place on any database at or above the `5.0.0` support floor (`user_version >= 11`).
  - **Removed Configuration Knobs (`{§configuration-panel}`):** `PLURNK_SERVICE_PROMPT_PREVIEW` and `PLURNK_SERVICE_LOG_BUDGET_SUMMARY` are retired; remove them from `.env` files if present.
  - **Model-Facing Heredoc Syntax (`{§code-grammar}`):** Canonical Code Mode emits `await`-free `<service>.<tool>({ ... })` calls with `<<<EOF` heredoc delimiters for multiline values, and `note`, `send`, `work`, `fork`, `done`, `fail`, and `kill` carry their body in `text`.

## 4.0.2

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

## 4.0.1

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

## 4.0.0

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

## 3.0.3

### Patch Changes

- Replace per-`(principal, threadId)` worker ownership with a single workspace-scoped operator owner (`agui://operator`), derive owner interactivity from the live union of attached AG-UI client Runs in the workspace, deliver proposal and `question` interrupts across every attached client Run with idempotent resolution convergence, and refresh the Models.dev snapshot to `@opencode-ai/models@0.0.114` (#1231).

## 3.0.2

### Patch Changes

- b28031f: `@opencode-ai/models` moves to `^0.0.113` ({§model-catalog-build}).
  `effort-unsupported` and `effort-invalid` name the route's supported or valid
  efforts in `recovery`, and `provider-unavailable` includes the provider's
  instantiation failure ({§session-effort}, {§problems-functionality}).

## 3.0.1

### Patch Changes

- Third-party dependencies pulled forward to their latest stable versions: the
  AI SDK providers and `ai`, the MCP SDK, the OpenTelemetry packages, `express`,
  `music-metadata`, `smol-toml`, `web-tree-sitter`, `xpath`, `zod`, and the
  Models.dev catalog snapshot. `json-p3` stays at 2.3.1 while its newer archive
  requires a TypeScript compiler in production installs.

## 3.0.0

### Major Changes

- 8d9fb11: `retiredProviderNames()` is removed. A provider segment resolves only as a
  Models.dev id; any other segment resolves to nothing.

## 2.0.0

### Major Changes

- Establish the coordinated 2.0 baseline and independent package versioning. From
  this release onward, each package follows its own SemVer contract; compatible
  unchanged dependencies no longer force synchronized releases. Library and
  extension dependencies declare compatible ranges, while the service records its
  assembled dependency selection. Exact tested compositions accompany releases.
