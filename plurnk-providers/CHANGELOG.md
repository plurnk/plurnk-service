# @plurnk/plurnk-providers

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
  - @plurnk/plurnk-aliases@14.12.0
  - @plurnk/plurnk-models@14.12.0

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
  - @plurnk/plurnk-models@14.11.0
  - @plurnk/plurnk-aliases@14.11.0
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
  - @plurnk/plurnk-aliases@14.10.0
  - @plurnk/plurnk-meta@14.10.0
  - @plurnk/plurnk-models@14.10.0

## 14.9.1

No changes in this release.

## 14.9.0

### Patch Changes

- Updated dependencies [5774e11]
  - @plurnk/plurnk-contracts@14.9.0
  - @plurnk/plurnk-models@14.9.0
  - @plurnk/plurnk-aliases@14.9.0
  - @plurnk/plurnk-meta@14.9.0

## 14.8.0

### Patch Changes

- @plurnk/plurnk-aliases@14.8.0
  - @plurnk/plurnk-contracts@14.8.0
  - @plurnk/plurnk-meta@14.8.0
  - @plurnk/plurnk-models@14.8.0

## 14.7.1

No changes in this release.

## 14.7.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.7.0
  - @plurnk/plurnk-models@14.7.0
  - @plurnk/plurnk-aliases@14.7.0
  - @plurnk/plurnk-meta@14.7.0

## 14.6.0

### Patch Changes

- Updated dependencies [6ded04e]
  - @plurnk/plurnk-contracts@14.6.0
  - @plurnk/plurnk-aliases@14.6.0
  - @plurnk/plurnk-meta@14.6.0
  - @plurnk/plurnk-models@14.6.0

## 14.5.0

### Patch Changes

- 8602d32: Intern per-turn `assistantReplay` entries into content-addressed `contents` via
  `turn_assistant_replays` (`043_content_addressed_assistant_replay.sql`) to
  eliminate $O(N^2)$ inline `turns.packet` signature duplication, and filter
  `RequestPacket.assistantReplay` to the active target model's `(api, provider,
  model)` while preserving round-trip replay across model switches (#1806).
- Updated dependencies [6678527]
- Updated dependencies [4cf45ec]
  - @plurnk/plurnk-contracts@14.5.0
  - @plurnk/plurnk-meta@14.5.0
  - @plurnk/plurnk-aliases@14.5.0
  - @plurnk/plurnk-models@14.5.0

## 14.4.0

### Patch Changes

- Updated dependencies [5108631]
- Updated dependencies [d67ddc6]
  - @plurnk/plurnk-contracts@14.4.0
  - @plurnk/plurnk-aliases@14.4.0
  - @plurnk/plurnk-meta@14.4.0
  - @plurnk/plurnk-models@14.4.0

## 14.3.0

### Patch Changes

- Adopt `@earendil-works/pi-ai` `1.12.0` (#1800).
- Updated dependencies [c6f79ac]
- Updated dependencies
  - @plurnk/plurnk-contracts@14.3.0
  - @plurnk/plurnk-aliases@14.3.0
  - @plurnk/plurnk-meta@14.3.0
  - @plurnk/plurnk-models@14.3.0

## 14.2.0

### Minor Changes

- Add key-name-indifferent encrypted write-only `secret?: boolean` config writes at `workspace` and `service` scopes, workspace-scoped BYOK provider credentials/aliases/endpoints, and `PLURNK_PROVIDERS_PUBLIC_ONLY` / `PLURNK_PROVIDERS_HTTPS_ONLY` outbound SSRF confinement (#716); add `workspace.files.mkdir` (`_plurnk/workspace/files/mkdir`) and `kind: "dir"` empty-folder projection across rooted and headless workspaces (#718); prevent `PlurnkActorSession` background prompt auto-reconnect after mid-flight transport disconnect (#714); wire downstream Homebrew/Arch distribution updates and zero-secret GitHub Actions verification into release finalization and CI (#708, #709, #717); and update `@plurnk/plurnk-web` (`^14.1.0`), `@opencode-ai/models` (`^0.0.174`), `glob` (`^15.0.10`), and `minimatch` (`^11.0.22`) (#706, #717, #719).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.2.0
  - @plurnk/plurnk-models@14.2.0
  - @plurnk/plurnk-aliases@14.2.0
  - @plurnk/plurnk-meta@14.2.0

## 14.1.0

### Minor Changes

- - **Agentic Operating Environment Tenancy, SCIM 2.0 Actors & Local Operator WAG:** Add 3-role tenancy isolation (`workspace`, `actor`, `steward`), monotonic session capability-scope ceilings (`sessions_capability_scope_monotonic`, SQLite migration `042`), SCIM 2.0 actor profile claims and `mergeScimActorProfile`, causal `targetActor` gate isolation, embedded `PlurnkActorSession` / application SDK helpers, and IdP-free local operator WAG token assertions (#687, #688, #691, #695, #697, #698, #699, #700).
  - **Unified RFC 5545 / RFC 8984 Obligations, Event Triggers & Cold Outcomes:** Extend `schedule` with RFC 5545 `VALUE=DATE` / bare `DTSTART` calendar rules (`@plurnk/plurnk-schedule/rules` and `scheduleEnvDefaults`), RFC 8984 Task obligations (`review`/`done`/`fail`/`due` transitions), declarative `on` event triggers (`plurnk.*` and `mcp.*`), unified attenuated session principal authority, and cold `FunctionalityAdapter.coldOutcomes` projections preserving dormant residency state (#693, #698, #700).
  - **Workspace `/entries` CAS, Lazy SEP-2640 MCP Skills & Peer-MCP RENO:** Add conditional `ETag` / `If-Match` workspace `/entries` CAS (`workspace:///` and `session://<name>/`), `workspace/entry-changed` and cold `session/replied` Watch parity, reply media attachments, declarative `PLURNK_MCP_<alias>_SKILLS` with lazy on-demand SEP-2640 skill asset materialization, peer-MCP RENO normalization (`<server>.<verb>` and 1-tool `## Summary` parameter signature projection), `done` RENO `text` + `data` preservation, `@agentclientprotocol/sdk` `^2.16.0` (`schema-v2.0.0-beta.9` Token Usage RFD `token_usage` and `usage_update.cumulativeUsage`), and `@earendil-works/pi-ai` `1.11.0` `schema_enforcement_failed` structured-output retries (#692, #695, #696, #698, #699, #702, #703, #704).

### Patch Changes

- 4f5f549: Add host-only `PLURNK_SERVICE_EXTENSIONS` third-party plugin admission across
  all five extension seams (`mimetype`, `exec`, `scheme`, `provider`, `module`)
  and `.env.defaults` floor discovery with bind-time startup diagnostics, add
  `plurnk-service backup [<source.db>] <dest.db> [--force] [--json]` for
  permission-hardened (`0600`) online `VACUUM INTO` database snapshots with
  `quick_check` verification, enforce `docker-compose.yml` major-tag parity in
  `package-provenance`, and publish multi-arch GHCR OCI daemon and Dev Container
  Feature artifacts during `release:finalize` (#701).
- Updated dependencies
- Updated dependencies [4f5f549]
- Updated dependencies [4390383]
  - @plurnk/plurnk-contracts@14.1.0
  - @plurnk/plurnk-meta@14.1.0
  - @plurnk/plurnk-models@14.1.0
  - @plurnk/plurnk-aliases@14.1.0

## 14.0.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.0.0
  - @plurnk/plurnk-aliases@14.0.0
  - @plurnk/plurnk-meta@14.0.0
  - @plurnk/plurnk-models@14.0.0

## 13.0.0

### Patch Changes

- @plurnk/plurnk-aliases@13.0.0
  - @plurnk/plurnk-contracts@13.0.0
  - @plurnk/plurnk-meta@13.0.0
  - @plurnk/plurnk-models@13.0.0

## 7.4.0

### Minor Changes

- Probe compatible-endpoint `inputModalities` during heterogeneous multimodal route-chain failover (`#1692`), normalize compound OpenRouter `stopReason` strings in `stream-forensics` (`#1694`), overhaul model-facing `docs/models.md` under `MODEL_DOC_STYLE.md` (`#1701`), and align package `LICENSE` (`#1693`).

## 7.3.0

### Minor Changes

- Add Stage 1 `$XDG_CONFIG_HOME/plurnk/conf.d/*.{conf,env}` drop-ins, `mcp.d/*.json` drop-ins beneath `mcp.json`, opt-in `system` vendor roots (`$XDG_CONFIG_DIRS`), and `PLURNK_SERVICE_EXEC_ENV_INCLUDE` (`#1685`), add `*_API_KEY_FILE` credential indirection, `StartedModule.reload()`, and `SIGHUP` Watch broadcasts (`#1682`), add `ServiceUsageStatus`, `service.usage.status`, and offline `plurnk-service usage` (`#1683`), add capability-checked heterogeneous route chains and failover (`#1684`), add host-only schedule recurrence and count caps (`#1678`) and workspace host-effect burst circuit breakers (`#1671`), and stop auto-vivifying uncreated workspaces on `_plurnk/action` (`404 workspace-not-found`, `#1676`).

### Patch Changes

- Eradicate `404` and state/policy recovery bloviation (`FILE_MISS_RECOVERY`), tier-match parser working forms (`mcp(...)` vs `<server>.<tool>(...)`), separate `Notice.directive` from `Notice.message`, and eliminate `title` + `detail` stuttering (`#1690`), classify deterministic provider/skill/HTTP permafails (`retryable: false`) and strip internal operator recovery mechanics and host paths from model-facing diagnostics (`#1675`), and refresh `@opencode-ai/models` (`0.0.158`), `glob` (`^15.0.2`), and `music-metadata` (`^13.1.0`) (`#1677`, `#1680`).
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @plurnk/plurnk-contracts@12.3.0
  - @plurnk/plurnk-aliases@2.1.0

## 7.2.0

### Minor Changes

- a538bed: Add native `google-vertex` Gemini catalog and streaming transport support,
  normalize wire-reported `usage.cost`, `usage.estimated_cost`, and BYOK charges
  on `openai-compatible` and `llama-server` gateways, and preserve additive cache
  hits and omitted-zero cache/reasoning token details across Anthropic Messages,
  Bedrock Converse, OpenAI Responses, Google/Vertex, and `llama-server` (#1654).

### Patch Changes

- 8c3ed2e: Align operator and integrator documentation across `INSTALL.md` and package
  READMEs with the runtime-neutral `v11` ACP/Watch/OAuth client SDKs,
  `service.<family>` Functionality overlays, per-server encrypted MCP secrets, and
  live encrypted `plurnk-service config set <KEY>` secret storage (#1660).
- Updated dependencies [7c06ba3]
- Updated dependencies [8c3ed2e]
- Updated dependencies [a538bed]
  - @plurnk/plurnk-contracts@12.1.0
  - @plurnk/plurnk-models@4.2.0

## 7.1.2

### Patch Changes

- Updated dependencies [be6b390]
- Updated dependencies [5ca1f2b]
- Updated dependencies [bca4b01]
- Updated dependencies [17b3518]
- Updated dependencies [ea75954]
  - @plurnk/plurnk-contracts@12.0.0
  - @plurnk/plurnk-meta@4.2.0

## 7.1.1

### Patch Changes

- Name `409 effort-unsupported` directly in `models.md` (#1611).

## 7.1.0

### Minor Changes

- eb0293a: Advertise per-family Functionality scopes (`policy.familyScopes`), retire
  `service.schedule.*` and `service.members.*` as workspace-only families, add
  `models.providers` and `config/changed` discrete notifications for live
  provider onboarding, and isolate MCP `${NAME}` expansion from daemon provider
  credentials and `PLURNK_*` secrets (#1588).
- ae4298a: Support `llama-server` and live compatible endpoint probing with isolated
  per-provider credentials on custom `PLURNK_PROVIDERS_PROVIDER_<ID>`
  declarations (#1596).
- 5bed5c7: Add opt-in outbound model-call attribution HTTP headers (`X-Plurnk-*`) via
  `PLURNK_PROVIDERS_ATTRIBUTION_HEADERS` and
  `PLURNK_PROVIDERS_PROVIDER_<NAME>_ATTRIBUTION_HEADERS`, plus a
  `ProviderMetadataSeam` (`registerProviderMetadataContributor`) in
  `@plurnk/plurnk-modules` projecting sanitized `X-Plurnk-Meta-*` headers on
  routes opting into `module` (#1573).

### Patch Changes

- 60038e1: Lazy-load `@earendil-works/pi-ai` transport modules, vendor SDK APIs, and
  per-provider compatibility metadata on first dispatch instead of eagerly at
  module load (#1577).
- Updated dependencies [eb0293a]
- Updated dependencies [12055f7]
- Updated dependencies [9319f97]
- Updated dependencies [1f24586]
- Updated dependencies [3d53337]
- Updated dependencies [6811419]
- Updated dependencies [ee510ef]
- Updated dependencies [e00435b]
- Updated dependencies [522a568]
  - @plurnk/plurnk-contracts@11.0.0
  - @plurnk/plurnk-models@4.1.0

## 7.0.1

### Patch Changes

- 0df49a9: Update `@earendil-works/pi-ai` (1.6.1), `@opencode-ai/models` (0.0.146), and
  `music-metadata` (13.0.1) (#1562).
- Updated dependencies [da974aa]
- Updated dependencies [f4c6ae9]
- Updated dependencies [8032dbd]
- Updated dependencies [11b9e32]
- Updated dependencies [4563cf3]
  - @plurnk/plurnk-contracts@10.1.0
  - @plurnk/plurnk-meta@4.1.0

## 7.0.0

### Major Changes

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
- 48c9599: Freeze v9.0 wire, `.env`, and SQLite contracts: unify approval policies onto
  `review | accept | reject` and add `_MS`/`_SEC` suffixes to duration knobs;
  move execution stream outputs onto `exec:///<runtime>/<id>`; serve computed
  `plurnk:///status.json` and `plurnk:///recent.json`, camelCase notification
  fields, `loop/started` and `loop/parked`, `session.rollback`, and `op.exec`;
  and squash SQLite migrations `001..025` into `025_baseline.sql` with in-place
  `026_exec_streams.sql` upgrade from `8.0.0` (#1533, #1538).

### Minor Changes

- d006146: Align exterior actor admission and slash-command boundaries (`#1553`, `#1555`,
  `#1557`), expose `log.read` loop-window parameters, mark `/script`
  terminal-only, enforce `PLURNK_PROVIDERS_RAWBODY` as `0 | 1`, rename
  `PLURNK_META_ACCEPTANCE_TIMEOUT_MS`, and erase post-`#1550` `.items`/`.enabled`
  compatibility shims (`#1559`).
- 95c20d4: Move `MCP_WIRE_TOOL` to `@plurnk/plurnk-contracts`; clean up provider error
  classes, Google/Bedrock fetch and non-image media projection, and `<think>`
  preservation; bound concluded stream maps and split `Module.test.ts` in
  `plurnk-acp`; cache compiled `/mcp` tool schemas; unify `ProposalLifecycle`
  diffs on `diff`; remove 0-byte `POLICY.md` and dead table stripping; rebalance
  `SPEC.md` contracts and `plurnk-spec-check`; and split offline `deps:check`
  from `deps:drift` (#1534).

### Patch Changes

- 52256f9: Update `@earendil-works/pi-ai` to `1.6.0`.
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
  - @plurnk/plurnk-meta@4.0.0

## 6.3.1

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
  - @plurnk/plurnk-meta@3.0.0

## 6.3.0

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
  - @plurnk/plurnk-meta@2.3.0

## 6.2.0

### Minor Changes

- d731c06: Auto-bound `InferenceAdmission` from probed `llama-server` `total_slots`
  (`effectiveMaxConcurrency`) and resize live endpoint semaphores in place across
  `.env` reloads (#1468).

### Patch Changes

- 36830a8: Preserve multi-turn user message prompt-cache prefixes across consecutive turns
  and honor explicit provider cache-control modes.
- Updated dependencies [9cc7191]
- Updated dependencies [36830a8]
- Updated dependencies [2bb831e]
- Updated dependencies [594047d]
  - @plurnk/plurnk-contracts@7.5.0

## 6.1.1

### Patch Changes

- Enable conversation-history prompt caching (`PLURNK_PROVIDERS_CACHE_WRITE_POLICY=conversation`) across Anthropic, OpenRouter Anthropic, and Bedrock Claude, scope provider package discovery to `@plurnk/*`, remove `PLURNK_PROVIDERS_PROVIDER_CLOUDFLARE_WORKERS_AI_REASONING_EFFORTS`, canonicalize Heredoc Code Mode (`<<<EOF`) and `{ text }` operation payloads, and lower the packet token floor to `~2,948` (#1412 #1419 #1420 #1421 #1422 #1423 #1424 #1425 #1426 #1427 #1428 #1429 #1430 #1431 #1432 #1433 #1434 #1435 #1436 #1437 #1438 #1439 #1441 #1444 #1450 #1451).

  ### Operator Migration Guide (5.x to 6.0.0)

  - **Upgrade client and daemon together:** Upgrade `@plurnk/plurnk` and `@plurnk/plurnk-service` to `6.0.0`.
  - **SQLite Schema Migrations (`015`–`018`, `{§db-migrations}`):** Chapters `015_session_message_keys.sql` (`session_messages` composite foreign keys and cascade deletes), `016_drop_unused_columns.sql` (retiring unused `streams.metadata`, `streams.lifetime`, `sessions.CompactionSummary`, `sessions.CompactionThroughLoop`, and `turns.parse_advisory` columns), `017_pending_derivation_indexes.sql` (partial indexes for incremental `SearchIndex.maintain`), and `018_content_dedup_payloads.sql` (interning `turn_sources` and `log_entries` payloads into `contents`) run automatically in place on any database at or above the `5.0.0` support floor (`user_version >= 11`).
  - **Removed Configuration Knobs (`{§configuration-panel}`):** `PLURNK_SERVICE_PROMPT_PREVIEW`, `PLURNK_SERVICE_LOG_BUDGET_SUMMARY`, and `PLURNK_PROVIDERS_PROVIDER_CLOUDFLARE_WORKERS_AI_REASONING_EFFORTS` are retired; remove them from `.env` files if present.
  - **Model-Facing Heredoc Syntax (`{§code-grammar}`):** Canonical Code Mode emits `await`-free `<service>.<tool>({ ... })` calls with `<<<EOF` heredoc delimiters for multiline values, and `note`, `send`, `work`, `fork`, `done`, `fail`, and `kill` carry their body in `text`.
- Updated dependencies
  - @plurnk/plurnk-contracts@7.4.0

## 6.1.0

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
  - @plurnk/plurnk-meta@2.2.0

## 6.0.3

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

## 6.0.2

### Patch Changes

- - Add the `personas` Functionality family (`persona://<name>/PERSONA.md`, `plurnk:///personas/personas.md`, `plurnk_personas`, and `workspace.personas.*` ACP actions) with `EDIT` and `KILL` support on `persona://` and `--persona` in `orientation` (`#1371`).
  - Export the closed `LOG_ENTRY_KINDS` union and `isLogEntryKind` guard from `@plurnk/plurnk-contracts`, simplify `logEntry.sql` and `TurnSources.sql` to direct column projections, and omit the redundant `NOTE` packet row object when the note emission is already materialized in the packet (`#1372`, `#1373`, `#1374`, `#1376`, `#1377`).
  - Reconcile ACP stream, `WAIT`, descendant replay, history-ceiling, and passive `session/resume` contracts and specifications (`#1375`, `#1378`, `#1379`).
  - Verify route-dependent provider credentials (`plurnk-service config verify`), scope the packaged systemd unit to `--user`, and erase retired GBNF and grammar-rail support (`#1363`, `#1364`, `#1365`, `#1366`, `#1367`, `#1369`, `#1370`).
- Updated dependencies
  - @plurnk/plurnk-contracts@7.1.0

## 6.0.1

### Patch Changes

- Emit ACP `WAIT` and `WORK`/`FORK` completion events, order streamed `output_rx` chunks after `tool_call`, scope `notice/event` to its owning session, project session-wide aggregate spend and parked loop state (`#1356`), replace compound `PLURNK_PROVIDERS_COST` with scalar `PLURNK_PROVIDERS_COST_<CATEGORY>` knobs, wire cost estimation into `compatibleProvider`, restore OpenAI-compatible streaming usage and normalize `llama-server` `timings` and `reasoning_content` chunk counts, and clarify curation phrasing on `plurnk.md` (`#1357`).

## 6.0.0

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

### Patch Changes

- Updated dependencies [39a8617]
  - @plurnk/plurnk-contracts@7.0.0
  - @plurnk/plurnk-models@4.0.0

## 5.0.2

### Patch Changes

- Replace per-`(principal, threadId)` worker ownership with a single workspace-scoped operator owner (`agui://operator`), derive owner interactivity from the live union of attached AG-UI client Runs in the workspace, deliver proposal and `question` interrupts across every attached client Run with idempotent resolution convergence, and refresh the Models.dev snapshot to `@opencode-ai/models@0.0.114` (#1231).

## 5.0.1

### Patch Changes

- c30873c: Pull external runtime and protocol dependencies across the platform
  constellation to their latest stable releases, including
  `@modelcontextprotocol/client` and `@modelcontextprotocol/core` `2.4.0`,
  `json-p3` `^3.0.1`, `ai` `7.0.152` and its `@ai-sdk/*` providers,
  `eventsource-parser` `^4.1.2`, `linkedom` `^0.18.14`, `marked` `^18.1.1`,
  `music-metadata` `^12.2.3`, and `zod` `^4.6.7` (#1227).
- 2b882f9: Translate the calibrated curation budget additively by measured overhead
  without extrapolating unmeasured content, remove daemon-side row shedding at
  the context wall, resolve `PLURNK_PROVIDERS_OUTPUT_FLOOR` percentages against
  the effective output ceiling, and refuse model changes whose calibrated budget
  cannot hold the worker's current context with `413 context-exceeds-model-budget`
  ({§tokenomics-calibrated-readout}, {§context-wall}, {§provider-output-floor},
  {§session-model-selection}) (#1225).

## 5.0.0

### Major Changes

- 72cfbc3: A detected llama-server route admits `off` and `adaptive`. A fixed effort needs
  `PLURNK_PROVIDERS_REASONING_EFFORTS` (alias form `_<alias>`) naming the levels
  its chat template distinguishes; an undeclared fixed `PLURNK_PROVIDERS_EFFORT`
  is refused at construction. A compatible route without a template refuses a
  fixed effort without naming a declaration (#1200).

### Patch Changes

- 19df83f: Specifications: every extension handler states its contract in a shipped
  `SPEC.md`; READMEs reduced to usage; new tags for the aliases cascade, the
  result-shape guards, the card read per wake and the llama-server effort posture.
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

## 4.0.0

### Major Changes

- 5450069: The finish reason is the AI SDK's unified classification; the raw vendor value
  rides beside it. A finish the SDK classifies as `error` fails the attempt as
  `generation_failed` (502, not re-issued; Core settles it on the provider
  response contract). The dropped-output rule, its `output_dropped` kind and
  `PLURNK_PROVIDERS_DROPPED_OUTPUT_TOKENS` are gone: billed output tokens are
  accounting, never evidence of missing text, so a completed answer is admitted
  with absent, summarized or verbatim reasoning (#1156, #1157).

### Patch Changes

- Updated dependencies [f320b9b]
- Updated dependencies [a619ed6]
- Updated dependencies [acffc4f]
- Updated dependencies [dc0808c]
  - @plurnk/plurnk-contracts@5.0.0

## 3.0.3

- Align worker terminology and the contracts 4.0 dependency without changing
  provider routing or tuning.

## 3.0.2

### Patch Changes

- f044435: A request cancelled through a shared abort signal keeps its own failure
  evidence: the SDK now rejects every request on that signal with the same reason
  object, so the transport wraps it per request before keying evidence on it.
- Third-party dependencies pulled forward to their latest stable versions: the
  AI SDK providers and `ai`, the MCP SDK, the OpenTelemetry packages, `express`,
  `music-metadata`, `smol-toml`, `web-tree-sitter`, `xpath`, `zod`, and the
  Models.dev catalog snapshot. `json-p3` stays at 2.3.1 while its newer archive
  requires a TypeScript compiler in production installs.
- Updated dependencies [960777f]
- Updated dependencies [f383d7d]
- Updated dependencies [0b7f8b1]
- Updated dependencies [42058d0]
- Updated dependencies [c8b3bb9]
  - @plurnk/plurnk-contracts@3.2.0

## 3.0.1

### Patch Changes

- a77e136: Read one fresh environment snapshot per alias projection instead of repeatedly
  enumerating host variables for every knob, preserving precedence and live edits.
- 7de7f76: Link packet and physical-request evidence through readable Markdown. Preserve
  failure and missing-evidence distinctions; support opt-in capture of final
  SDK-dispatched request bodies while omitting headers and URL details.
- 1d585b4: Render each notice in the model packet as one alert callout in the card's own
  form: the level picks the callout, an optional `directive` (`YOU MUST`,
  `YOU SHOULD`, ...) leads, then the factual message and the kind. Notices about
  the model's own output carry a directive; environment notices carry none.
- Updated dependencies [0060c82]
- Updated dependencies [6769a6a]
- Updated dependencies [1d585b4]
- Updated dependencies [eb33a1f]
- Updated dependencies [9f8e27b]
  - @plurnk/plurnk-contracts@3.1.0
  - @plurnk/plurnk-meta@2.1.0

## 3.0.0

### Major Changes

- 8d9fb11: `RequestFields.rejectRetired` is removed. The providers package reads only its
  declared keys; it names no other key to refuse it.
- 06960fc: The provider notice `grammar_unenforced` is now `output_unaccounted`, and its
  message states the two counts: the output tokens billed and the tokens visible
  across content and reasoning.

### Patch Changes

- 85bcf56: Pin the AI SDK runtime and provider adapters to the verified dependency
  versions, preserving the tested SDK selection in fresh consumer installs.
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
- Updated dependencies [69f3ffe]
- Updated dependencies [8d9fb11]
- Updated dependencies [4153042]
- Updated dependencies [6c33cec]
- Updated dependencies [06960fc]
- Updated dependencies [f1bbc46]
- Updated dependencies [85bcf56]
- Updated dependencies [85bcf56]
  - @plurnk/plurnk-contracts@3.0.1
  - @plurnk/plurnk-models@3.0.0

## 2.0.0

### Major Changes

- Establish the coordinated 2.0 baseline and independent package versioning. From
  this release onward, each package follows its own SemVer contract; compatible
  unchanged dependencies no longer force synchronized releases. Library and
  extension dependencies declare compatible ranges, while the service records its
  assembled dependency selection. Exact tested compositions accompany releases.

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-meta@2.0.0
  - @plurnk/plurnk-contracts@2.0.0
  - @plurnk/plurnk-aliases@2.0.0
  - @plurnk/plurnk-models@2.0.0
