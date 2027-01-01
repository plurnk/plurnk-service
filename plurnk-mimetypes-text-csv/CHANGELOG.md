# @plurnk/plurnk-mimetypes-text-csv

## 14.12.1

No changes in this release.

## 14.12.0

No changes in this release.

## 14.11.0

No changes in this release.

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

No changes in this release.

## 14.8.0

No changes in this release.

## 14.7.1

No changes in this release.

## 14.7.0

No changes in this release.

## 14.6.0

No changes in this release.

## 14.5.0

No changes in this release.

## 14.4.0

No changes in this release.

## 14.3.0

No changes in this release.

## 14.2.0

No changes in this release.

## 14.1.0

No changes in this release.

## 14.0.0

### Patch Changes

- @plurnk/plurnk-mimetypes@14.0.0

## 13.0.0

### Patch Changes

- @plurnk/plurnk-mimetypes@13.0.0

## 2.0.4

### Patch Changes

- 6417e49: Reduce cold-boot, CLI-command, and workspace-activation memory footprint
  (#1582):
  
  - Set `NODE_OPTIONS=--max-semi-space-size=4` and `MALLOC_ARENA_MAX=2` in
    `plurnk-core/plurnk.service` and document V8 semi-space/old-space/arena
    tuning in `plurnk-core/INSTALL.md`.
  - Export `BaseHandler`, `HandlerContent`, and `projectJsonToXml` from
    `@plurnk/plurnk-mimetypes/runtime` and migrate built-in leaf mimetype
    handlers off the eager barrel onto `/runtime`, deferring structural query
    imports until invoked.
  - Lazy-load `yaml` on first frontmatter parse in `@plurnk/plurnk-agent-skills`
    and `@plurnk/plurnk-mimetypes-text-markdown`.
  - Dynamically import `Daemon`, `HttpListener`, `ServiceModules`, and
    `ProviderInstantiate` in `plurnk-core/src/service.ts` so CLI control commands
    avoid booting the full daemon and ACP graph.

## 2.0.3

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

## 2.0.2

### Patch Changes

- 19df83f: Specifications: every extension handler states its contract in a shipped
  `SPEC.md`; READMEs reduced to usage; new tags for the aliases cascade, the
  result-shape guards, the card read per wake and the llama-server effort posture.

## 2.0.1

### Patch Changes

- Updated dependencies [06960fc]
- Updated dependencies [8d9fb11]
  - @plurnk/plurnk-mimetypes@3.0.0

## 2.0.0

### Major Changes

- Establish the coordinated 2.0 baseline and independent package versioning. From
  this release onward, each package follows its own SemVer contract; compatible
  unchanged dependencies no longer force synchronized releases. Library and
  extension dependencies declare compatible ranges, while the service records its
  assembled dependency selection. Exact tested compositions accompany releases.

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-mimetypes@2.0.0
