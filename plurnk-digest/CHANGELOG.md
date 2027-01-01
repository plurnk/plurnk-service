# @plurnk/plurnk-digest

## 14.12.1

No changes in this release.

## 14.12.0

### Patch Changes

- 530967e: Convert `TokenCalibration` and forensic `Room` estimates by the latest settled
  emission's exact rational `weight / reported` ratio so `wholeBudget` and wall
  estimates scale proportionally across packet growth and `kill` curation drops
  (#1877).
- dc01515: Align `Room:` wall-estimate reconstruction (`{§digest-forensic-fidelity}`)
  with additive `{§tokenomics}` token calibration
  (`max(0, weight - (wholeBudget - capacity))`) (#1876).
- Updated dependencies
- Updated dependencies [9d21f2e]
- Updated dependencies [36e616a]
- Updated dependencies [30a59f5]
- Updated dependencies [b9ab62b]
  - @plurnk/plurnk-contracts@14.12.0
  - @plurnk/plurnk-meta@14.12.0
  - @plurnk/plurnk-providers@14.12.0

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
  - @plurnk/plurnk-providers@14.11.0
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
  - @plurnk/plurnk-providers@14.10.0
  - @plurnk/plurnk-meta@14.10.0

## 14.9.1

### Patch Changes

- 9756f1c: Treat completed non-terminal `status = 102` turns (`completed_at != null`) as
  settled in `Atif.project` (`extra.partial: false`), omit `ops://` program text
  echo from `AtifStep.message` on tool-call turns, resolve the default
  `agent.version` dynamically from `@plurnk/plurnk-digest`'s `package.json`, and
  advance `@plurnk/plurnk-mimetypes-grammar-kotlin` to `2.0.1` (`tree-sitter-kotlin`
  `v1.2.0`) (#1834, #1835, #1836).

## 14.9.0

### Minor Changes

- 5774e11: Export Harbor ATIF-v1.7 trajectories via `Share.atif`,
  `GET /share?format=atif`, and `plurnk-service share --format=atif` (#1830);
  fall back to bounded polling when `HostResourceCache` watch hits `EMFILE`
  (#1712); refresh `plurnk-models` catalog to `@opencode-ai/models` `0.0.180`;
  and harden host-path hygiene while retiring hosted `ci.yml` (#1832).

### Patch Changes

- Updated dependencies [5774e11]
  - @plurnk/plurnk-contracts@14.9.0
  - @plurnk/plurnk-meta@14.9.0
  - @plurnk/plurnk-providers@14.9.0

## 14.8.0

### Patch Changes

- @plurnk/plurnk-contracts@14.8.0
  - @plurnk/plurnk-meta@14.8.0
  - @plurnk/plurnk-providers@14.8.0

## 14.7.1

No changes in this release.

## 14.7.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.7.0
  - @plurnk/plurnk-meta@14.7.0
  - @plurnk/plurnk-providers@14.7.0

## 14.6.0

### Patch Changes

- Updated dependencies [6ded04e]
  - @plurnk/plurnk-contracts@14.6.0
  - @plurnk/plurnk-meta@14.6.0
  - @plurnk/plurnk-providers@14.6.0

## 14.5.0

### Patch Changes

- Updated dependencies [8602d32]
- Updated dependencies [6678527]
- Updated dependencies [4cf45ec]
  - @plurnk/plurnk-providers@14.5.0
  - @plurnk/plurnk-contracts@14.5.0
  - @plurnk/plurnk-meta@14.5.0

## 14.4.0

### Patch Changes

- Updated dependencies [5108631]
- Updated dependencies [d67ddc6]
  - @plurnk/plurnk-contracts@14.4.0
  - @plurnk/plurnk-meta@14.4.0
  - @plurnk/plurnk-providers@14.4.0

## 14.3.0

### Patch Changes

- Updated dependencies [c6f79ac]
- Updated dependencies
  - @plurnk/plurnk-contracts@14.3.0
  - @plurnk/plurnk-meta@14.3.0
  - @plurnk/plurnk-providers@14.3.0

## 14.2.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.2.0
  - @plurnk/plurnk-providers@14.2.0
  - @plurnk/plurnk-meta@14.2.0

## 14.1.0

### Patch Changes

- Updated dependencies
- Updated dependencies [4f5f549]
  - @plurnk/plurnk-contracts@14.1.0
  - @plurnk/plurnk-providers@14.1.0
  - @plurnk/plurnk-meta@14.1.0

## 14.0.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.0.0
  - @plurnk/plurnk-meta@14.0.0
  - @plurnk/plurnk-providers@14.0.0

## 13.0.0

### Patch Changes

- @plurnk/plurnk-contracts@13.0.0
  - @plurnk/plurnk-meta@13.0.0
  - @plurnk/plurnk-providers@13.0.0

## 4.0.5

### Patch Changes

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
- Updated dependencies [9f5ddfa]
  - @plurnk/plurnk-contracts@12.4.0

## 4.0.4

### Patch Changes

- Updated dependencies [be6b390]
- Updated dependencies [5ca1f2b]
- Updated dependencies [bca4b01]
- Updated dependencies [17b3518]
- Updated dependencies [ea75954]
  - @plurnk/plurnk-contracts@12.0.0
  - @plurnk/plurnk-meta@4.2.0

## 4.0.3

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
- Updated dependencies [eb0293a]
- Updated dependencies [ae4298a]
- Updated dependencies [12055f7]
- Updated dependencies [60038e1]
- Updated dependencies [9319f97]
- Updated dependencies [1f24586]
- Updated dependencies [5bed5c7]
- Updated dependencies [3d53337]
  - @plurnk/plurnk-contracts@11.0.0
  - @plurnk/plurnk-providers@7.1.0

## 4.0.2

### Patch Changes

- Updated dependencies [b7af995]
- Updated dependencies [0ec73cf]
- Updated dependencies [26a53d2]
- Updated dependencies [c944ab3]
- Updated dependencies [fedefcf]
- Updated dependencies [380eec0]
- Updated dependencies [52256f9]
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
  - @plurnk/plurnk-providers@7.0.0

## 4.0.1

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @plurnk/plurnk-contracts@9.0.0
  - @plurnk/plurnk-meta@3.0.0

## 4.0.0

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

### Patch Changes

- Updated dependencies [2be0585]
- Updated dependencies [d0e6618]
  - @plurnk/plurnk-contracts@8.0.0
  - @plurnk/plurnk-meta@2.3.0
  - @plurnk/plurnk-providers@6.3.0

## 3.2.7

### Patch Changes

- Remove synthetic `reasoning` log entry rows (`PLURNK_SERVICE_REASONING_ROWS`, `PLURNK_SERVICE_REASONING_TRAILING_LINES`, and `reasoningRows` ledger) while retaining `reasoning://<session>/<L>/<T>` turn sources and `Reasonings:` turn counts (#1439 #1441).
- Updated dependencies
  - @plurnk/plurnk-contracts@7.4.0
  - @plurnk/plurnk-meta@2.2.1
  - @plurnk/plurnk-providers@6.1.1

## 3.2.6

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
  - @plurnk/plurnk-providers@6.1.0

## 3.2.5

### Patch Changes

- - Add the `personas` Functionality family (`persona://<name>/PERSONA.md`, `plurnk:///personas/personas.md`, `plurnk_personas`, and `workspace.personas.*` ACP actions) with `EDIT` and `KILL` support on `persona://` and `--persona` in `orientation` (`#1371`).
  - Export the closed `LOG_ENTRY_KINDS` union and `isLogEntryKind` guard from `@plurnk/plurnk-contracts`, simplify `logEntry.sql` and `TurnSources.sql` to direct column projections, and omit the redundant `NOTE` packet row object when the note emission is already materialized in the packet (`#1372`, `#1373`, `#1374`, `#1376`, `#1377`).
  - Reconcile ACP stream, `WAIT`, descendant replay, history-ceiling, and passive `session/resume` contracts and specifications (`#1375`, `#1378`, `#1379`).
  - Verify route-dependent provider credentials (`plurnk-service config verify`), scope the packaged systemd unit to `--user`, and erase retired GBNF and grammar-rail support (`#1363`, `#1364`, `#1365`, `#1366`, `#1367`, `#1369`, `#1370`).
- Updated dependencies
  - @plurnk/plurnk-contracts@7.1.0

## 3.2.4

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
  - @plurnk/plurnk-providers@6.0.0

## 3.2.3

### Patch Changes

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
- Updated dependencies [72cfbc3]
- Updated dependencies [dd52a9b]
- Updated dependencies [50fbe81]
- Updated dependencies [4e4cb32]
- Updated dependencies [06d4a8d]
- Updated dependencies [39f234e]
- Updated dependencies [19df83f]
- Updated dependencies [de4fc63]
- Updated dependencies [de9ce8f]
- Updated dependencies [f3cd7de]
- Updated dependencies [4a048a8]
- Updated dependencies [2e5b2c1]
  - @plurnk/plurnk-contracts@6.0.0
  - @plurnk/plurnk-providers@5.0.0

## 3.2.2

### Patch Changes

- Updated dependencies [5450069]
- Updated dependencies [f320b9b]
- Updated dependencies [a619ed6]
- Updated dependencies [acffc4f]
- Updated dependencies [dc0808c]
  - @plurnk/plurnk-providers@4.0.0
  - @plurnk/plurnk-contracts@5.0.0

## 3.2.1

- Preserve the selected workspace's identity when it contains no workers.
- Label share, digest and requiem errors once at the calling command boundary.
- Preserve native ECMAScript resource management for Node 26.
- Uses contracts 4.0.

## 3.2.0

### Minor Changes

- 0e495aa: Persist approval decisions before applying effects, retain their resolving
  authority and submitted overrides independently of operation results, and expose
  that evidence in forensic reports.

### Patch Changes

- f3d34f1: The digest's health label counts refusals of the model's statements and leaves
  the capacity contract's 413 rows out, so a loop that concluded under a binding
  context budget reads CLEAN rather than DEGENERATE-WIN.
- 0e495aa: Apply response retention to complete provider-request payloads without deleting
  identities or accounting. Record expiry explicitly, and collect native snapshots
  only after retained history and in-flight publication release them.
- Updated dependencies [960777f]
- Updated dependencies [f383d7d]
- Updated dependencies [0b7f8b1]
- Updated dependencies [42058d0]
- Updated dependencies [c8b3bb9]
  - @plurnk/plurnk-contracts@3.2.0

## 3.1.0

### Minor Changes

- 1734172: Preserve inherited-history and ambient-event provenance in forensic log exports.
- 7a678da: Replay each turn of the loop as the NOTEs it wrote, in the model's own voice:
  one assistant message between the turn's emission record and its results,
  holding every content NOTE whole and in order. Every other operation is omitted;
  its receipt in the log is its record and the program stays readable at `ops://`.
  A replayed turn's emission row carries the legend of its NOTEs, one numbered
  line per NOTE with its `log:///` path and weight, and those NOTE rows render
  nowhere else; retiring a NOTE row retires it from the replay too. A turn that is
  not replayed, an earlier loop or a program omitted at the wall, shows its NOTEs
  as ordinary rows: a NOTE's text is in the packet once, as replay or as row.
  Preserve native attachments, cache-prefix stability, capacity accounting, and
  historical request roles.
  
  Expose message roles in packet section drafts. Preserve retained packet sections
  and their content-addressed items when upgrading the database.
  
  Add a readable, ordered request artifact and show each turn's input role
  sequence in the digest, distinguishing assistant input history from newly
  emitted output.

### Patch Changes

- 7de7f76: Link packet and physical-request evidence through readable Markdown. Preserve
  failure and missing-evidence distinctions; support opt-in capture of final
  SDK-dispatched request bodies while omitting headers and URL details.
- Updated dependencies [0060c82]
- Updated dependencies [6769a6a]
- Updated dependencies [1d585b4]
- Updated dependencies [eb33a1f]
- Updated dependencies [9f8e27b]
  - @plurnk/plurnk-contracts@3.1.0
  - @plurnk/plurnk-meta@2.1.0

## 3.0.0

### Major Changes

- 0addc81: The worker summary gains a `Room:` line: the budget the model was shown, in
  provider tokens, against the capacity, and the wall's estimate against the
  provider's count, marking requests the estimate admitted over the wall.
  `EvidencePacket` carries `weight` and `budget`; an evidence implementation must
  provide them.

### Patch Changes

- 8d9fb11: Retired names, settings and shapes are erased; nothing recognizes them to refuse
  or translate them. A setting the package does not read is inert, and an
  undeclared value fails through the package's ordinary check.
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
- Updated dependencies [85bcf56]
- Updated dependencies [f1bbc46]
- Updated dependencies [85bcf56]
- Updated dependencies [503ea87]
- Updated dependencies [85bcf56]
  - @plurnk/plurnk-contracts@3.0.1
  - @plurnk/plurnk-providers@3.0.0

## 2.0.0

### Major Changes

- Move Skills ownership to `@plurnk/plurnk-skills` and reporting to
  `@plurnk/plurnk-digest`. The service no longer exports `Skill`, `/digest`, or
  `/share`. Reporting consumers import the named `Digest` and `Share` exports from
  `@plurnk/plurnk-digest` and supply `openEvidence: EvidenceReader.open`, with
  `EvidenceReader` imported from `@plurnk/plurnk-service/evidence`.

  Rename `PLURNK_SERVICE_SKILLS_FETCH_TIMEOUT_MS` to
  `PLURNK_SKILLS_FETCH_TIMEOUT_MS`, and `PLURNK_SERVICE_REQUIEM_MAX_TOKENS` and
  `PLURNK_SERVICE_REQUIEM_RETRY_MAX_TOKENS` to `PLURNK_DIGEST_REQUIEM_MAX_TOKENS`
  and `PLURNK_DIGEST_REQUIEM_RETRY_MAX_TOKENS`. Retired names are rejected rather
  than maintained as aliases. The CLI's `share` command remains unchanged, and
  existing databases are upgraded in place.
- Establish the coordinated 2.0 baseline and independent package versioning. From
  this release onward, each package follows its own SemVer contract; compatible
  unchanged dependencies no longer force synchronized releases. Library and
  extension dependencies declare compatible ranges, while the service records its
  assembled dependency selection. Exact tested compositions accompany releases.

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-meta@2.0.0
  - @plurnk/plurnk-contracts@2.0.0
  - @plurnk/plurnk-providers@2.0.0
