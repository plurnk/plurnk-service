# @plurnk/plurnk-execs

## 14.12.1

No changes in this release.

## 14.12.0

### Patch Changes

- Updated dependencies
- Updated dependencies [9d21f2e]
- Updated dependencies [36e616a]
- Updated dependencies [30a59f5]
- Updated dependencies [afe244a]
- Updated dependencies [80d6eb7]
- Updated dependencies [b9ab62b]
  - @plurnk/plurnk-contracts@14.12.0
  - @plurnk/plurnk-meta@14.12.0
  - @plurnk/plurnk-parser@14.12.0
  - @plurnk/plurnk-schemes@14.12.0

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
  - @plurnk/plurnk-parser@14.11.0
  - @plurnk/plurnk-meta@14.11.0
  - @plurnk/plurnk-schemes@14.11.0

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
  - @plurnk/plurnk-parser@14.10.0
  - @plurnk/plurnk-meta@14.10.0
  - @plurnk/plurnk-schemes@14.10.0

## 14.9.1

No changes in this release.

## 14.9.0

### Patch Changes

- Updated dependencies [5774e11]
  - @plurnk/plurnk-contracts@14.9.0
  - @plurnk/plurnk-meta@14.9.0
  - @plurnk/plurnk-parser@14.9.0
  - @plurnk/plurnk-schemes@14.9.0

## 14.8.0

### Patch Changes

- @plurnk/plurnk-contracts@14.8.0
  - @plurnk/plurnk-meta@14.8.0
  - @plurnk/plurnk-parser@14.8.0
  - @plurnk/plurnk-schemes@14.8.0

## 14.7.1

No changes in this release.

## 14.7.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.7.0
  - @plurnk/plurnk-parser@14.7.0
  - @plurnk/plurnk-meta@14.7.0
  - @plurnk/plurnk-schemes@14.7.0

## 14.6.0

### Patch Changes

- Updated dependencies [6ded04e]
  - @plurnk/plurnk-contracts@14.6.0
  - @plurnk/plurnk-meta@14.6.0
  - @plurnk/plurnk-parser@14.6.0
  - @plurnk/plurnk-schemes@14.6.0

## 14.5.0

### Patch Changes

- Updated dependencies [6678527]
- Updated dependencies [4cf45ec]
  - @plurnk/plurnk-contracts@14.5.0
  - @plurnk/plurnk-meta@14.5.0
  - @plurnk/plurnk-parser@14.5.0
  - @plurnk/plurnk-schemes@14.5.0

## 14.4.0

### Patch Changes

- Updated dependencies [5108631]
- Updated dependencies [d67ddc6]
  - @plurnk/plurnk-contracts@14.4.0
  - @plurnk/plurnk-parser@14.4.0
  - @plurnk/plurnk-meta@14.4.0
  - @plurnk/plurnk-schemes@14.4.0

## 14.3.0

### Patch Changes

- Updated dependencies [c6f79ac]
- Updated dependencies
- Updated dependencies [e7a84d0]
  - @plurnk/plurnk-contracts@14.3.0
  - @plurnk/plurnk-parser@14.3.0
  - @plurnk/plurnk-meta@14.3.0
  - @plurnk/plurnk-schemes@14.3.0

## 14.2.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.2.0
  - @plurnk/plurnk-meta@14.2.0
  - @plurnk/plurnk-parser@14.2.0
  - @plurnk/plurnk-schemes@14.2.0

## 14.1.0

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
- Updated dependencies [94645f7]
  - @plurnk/plurnk-contracts@14.1.0
  - @plurnk/plurnk-parser@14.1.0
  - @plurnk/plurnk-meta@14.1.0
  - @plurnk/plurnk-schemes@14.1.0

## 14.0.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.0.0
  - @plurnk/plurnk-parser@14.0.0
  - @plurnk/plurnk-schemes@14.0.0
  - @plurnk/plurnk-meta@14.0.0

## 13.0.0

### Patch Changes

- @plurnk/plurnk-contracts@13.0.0
  - @plurnk/plurnk-meta@13.0.0
  - @plurnk/plurnk-parser@13.0.0
  - @plurnk/plurnk-schemes@13.0.0

## 5.0.2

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

## 5.0.1

### Patch Changes

- Updated dependencies [eb0293a]
- Updated dependencies [12055f7]
- Updated dependencies [91be321]
- Updated dependencies [9319f97]
- Updated dependencies [1f24586]
- Updated dependencies [3d53337]
  - @plurnk/plurnk-contracts@11.0.0
  - @plurnk/plurnk-parser@6.1.0
  - @plurnk/plurnk-schemes@3.6.0

## 5.0.0

### Major Changes

- 48c9599: Freeze v9.0 wire, `.env`, and SQLite contracts: unify approval policies onto
  `review | accept | reject` and add `_MS`/`_SEC` suffixes to duration knobs;
  move execution stream outputs onto `exec:///<runtime>/<id>`; serve computed
  `plurnk:///status.json` and `plurnk:///recent.json`, camelCase notification
  fields, `loop/started` and `loop/parked`, `session.rollback`, and `op.exec`;
  and squash SQLite migrations `001..025` into `025_baseline.sql` with in-place
  `026_exec_streams.sql` upgrade from `8.0.0` (#1533, #1538).

### Minor Changes

- 13b5960: Harden OAuth `requested_subject`, bounded RFC 7591 registration, and session
  logout; fix `/mcp` resource errors, binary blobs, `ProposalPolicy` checks,
  `2025-06-18` client interop, and CORS; fix `/acp` reverse-proxy origins,
  `/entry` binary streaming, and `/notifications` `resync` cursors; and thread
  `ExecStatement.env` structurally (#1532).

### Patch Changes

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
  - @plurnk/plurnk-parser@6.0.0

## 4.3.1

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @plurnk/plurnk-contracts@9.0.0
  - @plurnk/plurnk-parser@5.1.0
  - @plurnk/plurnk-meta@3.0.0
  - @plurnk/plurnk-schemes@3.5.0

## 4.3.0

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
  - @plurnk/plurnk-schemes@3.4.0

## 4.2.1

### Patch Changes

- 9213046: Isolate per-knob summaries in `EnvCatalog.candidates` from blank-line-separated
  file/section prose and strip internal `{§tag}` citations (#1470).
- 69b685e: Polish Turn-0 packet orientation, render MCP server tool rosters as `Tools: ...`
  without synthetic bracketed tool names or 256-character truncation, deduplicate
  `skill://plurnk/!(SKILL).md` in initial discovery, preserve optional `?` markers
  on `anyOf`/`oneOf`-only parameters in tool signature asides, and document
  `<@hash>` anchor provenance on `plurnk.edit` (#1473).
- Updated dependencies [9cc7191]
- Updated dependencies [36830a8]
- Updated dependencies [2bb831e]
- Updated dependencies [594047d]
  - @plurnk/plurnk-contracts@7.5.0
  - @plurnk/plurnk-parser@4.6.0

## 4.2.0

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

## 4.1.0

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
  - @plurnk/plurnk-meta@2.2.0

## 4.0.4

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

## 4.0.3

### Patch Changes

- 2b882f9: Surface required multi-value `enum` unions, one-level structured object/array
  shapes, and bounded optional property signatures (`name?: type`) in tool
  invocation asides and blank-invocation recovery fences, include the tool's
  working invocation fence in `invalid-tool-arguments` and `tool-reported-error`
  recovery, hold model Functionality mutations at the workspace boundary across
  `authorization-required` sign-in, and conclude loops when a turn pairs a reply
  `SEND` with `WAIT` and no live work remains ({§executor-input-schema-preview},
  {§executor-blank-invocation}, {§problems-mcp}, {§functionality-model-mutation},
  {§oauth-continuation}, {§wait-obligation-matrix}) (#1228).

## 4.0.2

### Patch Changes

- Updated dependencies [cfa2be9]
- Updated dependencies [ff99f76]
- Updated dependencies [a8200fb]
- Updated dependencies [65da58e]
- Updated dependencies [d2dcf47]
- Updated dependencies [d679cc5]
- Updated dependencies [25aadcf]
- Updated dependencies [cc3e9cb]
- Updated dependencies [1f136f9]
- Updated dependencies [f7e3b0e]
- Updated dependencies [558c0db]
- Updated dependencies [0cee49c]
- Updated dependencies [878d630]
- Updated dependencies [c3922c2]
- Updated dependencies [dd52a9b]
- Updated dependencies [50fbe81]
- Updated dependencies [4e4cb32]
- Updated dependencies [22ec9ca]
- Updated dependencies [06d4a8d]
- Updated dependencies [39f234e]
- Updated dependencies [19df83f]
- Updated dependencies [de4fc63]
- Updated dependencies [de9ce8f]
- Updated dependencies [f3cd7de]
- Updated dependencies [4a048a8]
- Updated dependencies [2e5b2c1]
  - @plurnk/plurnk-contracts@6.0.0
  - @plurnk/plurnk-schemes@3.3.0

## 4.0.1

### Patch Changes

- Updated dependencies [f320b9b]
- Updated dependencies [a619ed6]
- Updated dependencies [acffc4f]
- Updated dependencies [dc0808c]
  - @plurnk/plurnk-contracts@5.0.0
  - @plurnk/plurnk-parser@4.2.0

## 4.0.0

- **Breaking:** shell execution uses an absolute executable `SHELL`, falling
  back to `/bin/sh`, rather than promising POSIX syntax regardless of the
  environment. The exported `Shell` resolver is shared by execution and
  capability advertising, which names the resolved program/version/path.
- Account-resolution failures retain the host lookup's cause instead of
  misreporting every failure as an absent account.
- Uses contracts/parser 4.0.

## 3.2.0

### Minor Changes

- d99a836: An executor's preparation declares whether its invocation registers an input
  receiver (`ExecPreparation.input: "open"`; the subprocess and jq executors
  declare it when launched with `[{"stdin": "open"}]`), and SEND to an execution
  answers each state exactly: launched without input is refused at once naming
  the launch form; queued for a slot is refused at once and retryable; a declared
  receiver that has not opened yet is waited for within the input timeout, and
  the execution settling first closes input. A receiver registered without the
  declaration is the executor's defect and fails its run.

### Patch Changes

- Updated dependencies [3e3e2f4]
- Updated dependencies [157cf8f]
- Updated dependencies [a8df72c]
  - @plurnk/plurnk-schemes@3.2.0
  - @plurnk/plurnk-contracts@3.3.0

## 3.1.1

### Patch Changes

- 7163937: Document existing failure codes omitted from the owning specifications. Runtime
  behavior and failure identities are unchanged.
- Updated dependencies [960777f]
- Updated dependencies [f383d7d]
- Updated dependencies [0b7f8b1]
- Updated dependencies [42058d0]
- Updated dependencies [c8b3bb9]
  - @plurnk/plurnk-contracts@3.2.0

## 3.1.0

### Minor Changes

- 143eb55: Treat a command's exit code as its answer: a subprocess that exits resolves
  200 with its `exitCode`, zero or not, with no Problem, so a failing test run or
  a `grep` that matched nothing no longer appears in Errors. A process ended by
  a signal nobody sent it is a `terminated-by-signal` failure.
  
  Report a failed execution once: its status and Problem ride one conclusion
  row, and its other channel rows are plain reads. A stream stopped by its
  holder's own KILL concludes 200 instead of a 499 cancellation; a cancellation
  the holder did not ask for keeps its 499. A tool named as a shell command is
  core's `404 program-is-a-tool` receipt.

### Patch Changes

- Updated dependencies [0060c82]
- Updated dependencies [6769a6a]
- Updated dependencies [9e0a3b2]
- Updated dependencies [1d585b4]
- Updated dependencies [eb33a1f]
- Updated dependencies [7a678da]
- Updated dependencies [9f8e27b]
  - @plurnk/plurnk-contracts@3.1.0
  - @plurnk/plurnk-schemes@3.1.0
  - @plurnk/plurnk-meta@2.1.0

## 3.0.0

### Major Changes

- 8d9fb11: `ExecInfo.attribution` is removed; discovery's `packageAttributions` carries
  every package's tags.

### Patch Changes

- 06960fc: Diagnostics across the stack say what happened, never why. A refusal names what
  was read, what was done with it and where, and recovers with the construct's
  working form; rebuilt scopes, suggested operations, presumed causes and
  migration hints for retired forms are gone.
- f1bbc46: Offer the native `question` tool only to a worker whose owner would receive
  it: an interactive owner that declares the tool. Other workers do not see it
  at turn 0 or in the reserved reference set, and a call is refused with a
  recovery saying nobody is present to answer. The tool is on by default;
  `PLURNK_EXECS_QUESTION=0` remains the operator's switch to remove it.
  Teaching now says SEND carries progress updates and WAIT yields to children
  and streams, without changing either operation's behavior.
- 503ea87: A `PLURNK_*` key the operator's configuration file sets and no installed package
  declares is named at startup and by `config check`; nothing is refused.
  Each package panel declares the key families it reads by computed name, such as
  `# PLURNK_MCP_<alias>=<definition>`.
- Updated dependencies [8d9fb11]
- Updated dependencies [85bcf56]
- Updated dependencies [85bcf56]
- Updated dependencies [06960fc]
- Updated dependencies [c053b24]
- Updated dependencies [69f3ffe]
- Updated dependencies [8d9fb11]
- Updated dependencies [4153042]
- Updated dependencies [6c33cec]
- Updated dependencies [06960fc]
- Updated dependencies [f1bbc46]
- Updated dependencies [85bcf56]
- Updated dependencies [85bcf56]
  - @plurnk/plurnk-contracts@3.0.1
  - @plurnk/plurnk-schemes@3.0.0
  - @plurnk/plurnk-parser@3.0.1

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
  - @plurnk/plurnk-parser@2.0.0
  - @plurnk/plurnk-schemes@2.0.0
