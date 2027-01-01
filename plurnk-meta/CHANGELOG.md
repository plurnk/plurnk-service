# @plurnk/plurnk-meta

## 14.12.1

No changes in this release.

## 14.12.0

### Patch Changes

- 9d21f2e: Preserve `404 channel-not-found` on existing workspace file members, expose
  `#readable` on projected binary file members (`#1879`), and align
  `session.md` media projection teaching.
- Updated dependencies
- Updated dependencies [36e616a]
- Updated dependencies [30a59f5]
- Updated dependencies [b9ab62b]
  - @plurnk/plurnk-contracts@14.12.0

## 14.11.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.11.0

## 14.10.0

### Patch Changes

- Updated dependencies [a89237a]
  - @plurnk/plurnk-contracts@14.10.0

## 14.9.1

No changes in this release.

## 14.9.0

### Patch Changes

- Updated dependencies [5774e11]
  - @plurnk/plurnk-contracts@14.9.0

## 14.8.0

### Patch Changes

- @plurnk/plurnk-contracts@14.8.0

## 14.7.1

No changes in this release.

## 14.7.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.7.0

## 14.6.0

### Patch Changes

- Updated dependencies [6ded04e]
  - @plurnk/plurnk-contracts@14.6.0

## 14.5.0

### Minor Changes

- 4cf45ec: Complete universal web support across live in-place SSE `read`/`find`,
  method-neutral (`GET`/`POST`/`PUT`/`PATCH`) structured `application/jsonl` W3C
  SSE event streaming, authenticated `ws(s)://` opening-handshake `headers`,
  RFC 9113 `:method: "PATCH"` HTTP requests, and addressed-scheme preservation on
  accepted `http://`/`ws://` proposals (#1809).

### Patch Changes

- Updated dependencies [6678527]
  - @plurnk/plurnk-contracts@14.5.0

## 14.4.0

### Patch Changes

- Updated dependencies [5108631]
- Updated dependencies [d67ddc6]
  - @plurnk/plurnk-contracts@14.4.0

## 14.3.0

### Patch Changes

- Updated dependencies [c6f79ac]
- Updated dependencies
  - @plurnk/plurnk-contracts@14.3.0

## 14.2.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.2.0

## 14.1.0

### Minor Changes

- 4f5f549: Add host-only `PLURNK_SERVICE_EXTENSIONS` third-party plugin admission across
  all five extension seams (`mimetype`, `exec`, `scheme`, `provider`, `module`)
  and `.env.defaults` floor discovery with bind-time startup diagnostics, add
  `plurnk-service backup [<source.db>] <dest.db> [--force] [--json]` for
  permission-hardened (`0600`) online `VACUUM INTO` database snapshots with
  `quick_check` verification, enforce `docker-compose.yml` major-tag parity in
  `package-provenance`, and publish multi-arch GHCR OCI daemon and Dev Container
  Feature artifacts during `release:finalize` (#701).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.1.0

## 14.0.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.0.0

## 13.0.0

No changes in this release.

## 4.3.2

### Patch Changes

- Overhaul model-facing reference documentation under `MODEL_DOC_STYLE.md` (`#1701`) and ship package-level `MIT` `LICENSE` files (`#1693`).

## 4.3.1

### Patch Changes

- Retire `PLURNK_SERVICE_MEMBERS_MODEL_SCOPE` while auto-admitting explicit non-ignored model file reads (`#1681`), remove `@plurnk/plurnk-xr` from default `optionalDependencies` (`#1688`), keep `200` `log:///` `kill` receipts active (`{"retired": N}`, omitting `targets`) and refuse Turn-1 `_plurnk` `initialization` curation with `409 initialization-not-curatable` (`#1686`, `#1687`), detect idle-child `wait` deadlocks (`409 wait-deadlock`) and enforce OTP mailbox sovereignty and bilateral `send` completion (`#1674`, `#1687`), and coerce collision-free topic keys on model-tier `note` calls (`#1681`).

## 4.3.0

### Minor Changes

- 859fd44: Add dial-time `createPublicLookup` DNS-rebinding protection, `HTTPS_ONLY`
  scheme guards (`PLURNK_SCHEMES_HTTP_HTTPS_ONLY`, `PLURNK_MCP_HTTPS_ONLY`),
  streaming response and WebSocket frame bounds
  (`PLURNK_SCHEMES_HTTP_MAX_RESPONSE_BYTES`, `PLURNK_MCP_MAX_RESPONSE_BYTES`),
  outbound HTTP/WS timeouts and concurrency caps
  (`PLURNK_SCHEMES_HTTP_MAX_CONCURRENT`), `PLURNK_MCP_HOSTS`, and `ConfigPolicy`
  host-confinement floors (#1668).

## 4.2.0

### Minor Changes

- bca4b01: Add non-obligating passive (`reply: false`) and active cast (`reply: false,
  wake: true`) message delivery across `plurnk.send`, `ApplicationPort.runLoop`,
  and ACP `session/prompt` (`_meta.plurnk`) (#1615).

### Patch Changes

- 5ca1f2b: Normalize model self-session send calls, clarify silent done completion, and
  suppress blank or lateral-peer Watch session/replied events (#1614).

## 4.1.1

### Patch Changes

- Clarify `session://` scratch copying on self-branching `fork`, `ops://` conclusion vs. turn-program addressing, JSONPath string-slice auto-quoting vs. `422 edit-format-invalid` in `pattern.md`, and affirmative mechanism phrasing across `SKILL.md`, `extensibility.md`, `session.md`, and `pattern.md` (#1611).

## 4.1.0

### Minor Changes

- f4c6ae9: Enforce operator MCP workspace transport allowlist, public-URL SSRF guard for
  workspace MCP and direct HTTP/WS transports, and publish MCP policy via ACP
  (#1564).
- 8032dbd: Enforce unified physical `realpath` containment for local project-scoped skill
  and persona sources (`path-containment.ts` in `@plurnk/plurnk-meta`), and
  advertise registered Functionality `families` in `daemonPolicy()` (#1567, #1569).

## 4.0.0

### Major Changes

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

## 2.3.0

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

## 2.2.2

### Patch Changes

- 36830a8: Fold unique reference cues into `mcp:///plurnk/skills.json` and
  `skill://plurnk/pattern.md`, retire `skill://plurnk/recipes.md`, trim inline
  `pattern.md` summary examples and `SKILL.md` duplicate subtree prose, omit the
  initial project-root `find` aside, clarify turn-end `plurnk.wait` batching in
  `skill://plurnk/delegation.md`, and anchor `ONLY` batch submission, Open Work
  settlement (`plurnk.wait`) and delivery (`plurnk.done`), and `note` conclusions
  on `plurnk.md` (#1473).

## 2.2.1

### Patch Changes

- Compose OS system CA certificates (`tls.getCACertificates("system")`), Node bundled roots, and `NODE_EXTRA_CA_CERTS` in `syncAmbientHttp`, restrict extension package discovery to `@plurnk/*`, remove `recap.md` (`recapPath`), canonicalize Heredoc Code Mode (`<<<EOF`) across reference material, and lower the packet token floor to `~2,948` (#1412 #1419 #1420 #1421 #1422 #1423 #1424 #1425 #1426 #1427 #1428 #1429 #1430 #1431 #1432 #1433 #1434 #1435 #1436 #1437 #1438 #1439 #1441 #1444 #1451 #1455).

  ### Operator Migration Guide (5.x to 6.0.0)

  - **Upgrade client and daemon together:** Upgrade `@plurnk/plurnk` and `@plurnk/plurnk-service` to `6.0.0`.
  - **SQLite Schema Migrations (`015`–`018`, `{§db-migrations}`):** Chapters `015_session_message_keys.sql` (`session_messages` composite foreign keys and cascade deletes), `016_drop_unused_columns.sql` (retiring unused `streams.metadata`, `streams.lifetime`, `sessions.CompactionSummary`, `sessions.CompactionThroughLoop`, and `turns.parse_advisory` columns), `017_pending_derivation_indexes.sql` (partial indexes for incremental `SearchIndex.maintain`), and `018_content_dedup_payloads.sql` (interning `turn_sources` and `log_entries` payloads into `contents`) run automatically in place on any database at or above the `5.0.0` support floor (`user_version >= 11`).
  - **Removed Configuration Knobs (`{§configuration-panel}`):** `PLURNK_SERVICE_PROMPT_PREVIEW` and `PLURNK_SERVICE_LOG_BUDGET_SUMMARY` are retired; remove them from `.env` files if present.
  - **Model-Facing Heredoc Syntax (`{§code-grammar}`):** Canonical Code Mode emits `await`-free `<service>.<tool>({ ... })` calls with `<<<EOF` heredoc delimiters for multiline values, and `note`, `send`, `work`, `fork`, `done`, `fail`, and `kill` carry their body in `text`.

## 2.2.0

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

## 2.1.6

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

## 2.1.5

### Patch Changes

- - Add the `personas` Functionality family (`persona://<name>/PERSONA.md`, `plurnk:///personas/personas.md`, `plurnk_personas`, and `workspace.personas.*` ACP actions) with `EDIT` and `KILL` support on `persona://` and `--persona` in `orientation` (`#1371`).
  - Export the closed `LOG_ENTRY_KINDS` union and `isLogEntryKind` guard from `@plurnk/plurnk-contracts`, simplify `logEntry.sql` and `TurnSources.sql` to direct column projections, and omit the redundant `NOTE` packet row object when the note emission is already materialized in the packet (`#1372`, `#1373`, `#1374`, `#1376`, `#1377`).
  - Reconcile ACP stream, `WAIT`, descendant replay, history-ceiling, and passive `session/resume` contracts and specifications (`#1375`, `#1378`, `#1379`).
  - Verify route-dependent provider credentials (`plurnk-service config verify`), scope the packaged systemd unit to `--user`, and erase retired GBNF and grammar-rail support (`#1363`, `#1364`, `#1365`, `#1366`, `#1367`, `#1369`, `#1370`).

## 2.1.4

### Patch Changes

- Add `plurnk-service config show [--json]` with per-knob source attribution, secret redaction, and live daemon lock status, serve unauthenticated `/health` and `/healthz` readiness probes, mount `skill://plurnk/plurnk.service` and `skill://plurnk/plurnk.nginx.conf` for model self-orientation, and tolerate redundant matching `"name"` properties while isolating invalid entries in standalone `mcp.json` (`#1362`).

## 2.1.3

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

## 2.1.2

### Patch Changes

- 93c0d87: `instanceof ConfigurationError` recognizes a configuration error from any copy of
  the package by its name and key ({§configuration-error-identity}), so a module
  loaded from its own plugin root reports its configuration errors as its
  diagnostic instead of aborting daemon boot.

## 2.1.1

### Patch Changes

- d8a45b0: Resolve bulk EDIT and resource KILL selectors before mutation, preserving
  per-resource approvals, scopes, anchors and receipts. Require a single resolved
  resource for each COPY/MOVE glob operand before changing either side. Keep
  selected channels through fan-out and count concrete operations against
  configured command limits.
- 05e38b8: Resolve encoded file URLs through native filesystem interpretation without
  double-decoding stored names. Reads, mutations, client attachments, catalogs,
  packets and digest addresses share the same identity. Render ambiguous filenames
  as reusable file URLs while keeping ordinary paths project-relative.
  Keep MOVE source approval bound to the source operand after its destination lands.
- 0b7f8b1: Add shared named definition replacement, retaining enabledness and preserving
  the previous publication on refusal. Use it for repeated environment EDITs
  and explicit child environment overrides, and reject fresh skill preparation
  failures when their definitions change. Carry attempt-local admission data
  through preparation without changing live state; schedule replacements and
  retries affect timers and held delivery failures only after publication.
- 66fcb98: Preserve literal backslashes and escaped glob characters consistently in resource
  selection, file-URL selectors, membership scans, inspection and SQL membership
  checks. Use the standard glob engine instead of Node's fixed separator handling.

## 2.1.0

### Minor Changes

- 9f8e27b: Add `Knob.family(prefix)`, and recap lines: each
  `PLURNK_SERVICE_RECAP_LINE_<alias>` renders as one directive callout ahead of
  the recap source, and an empty value turns a shipped line off. None ships.

## 2.0.2

### Patch Changes

- 85bcf56: Serve AG-UI only at `/agui`, removing the root endpoint. Clients must use the
  advertised URL or append `/agui` to the daemon origin. The HTTP root is available
  to an independent module; when unclaimed it returns 404 after startup. Rootless
  daemons retain the same startup-admission and mount-ownership checks.
- 8d9fb11: Retired names, settings and shapes are erased; nothing recognizes them to refuse
  or translate them. A setting the package does not read is inert, and an
  undeclared value fails through the package's ordinary check.

## 2.0.0

### Major Changes

- Establish the coordinated 2.0 baseline and independent package versioning. From
  this release onward, each package follows its own SemVer contract; compatible
  unchanged dependencies no longer force synchronized releases. Library and
  extension dependencies declare compatible ranges, while the service records its
  assembled dependency selection. Exact tested compositions accompany releases.
