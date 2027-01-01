# @plurnk/plurnk-client-kit

## 14.12.1

No changes in this release.

## 14.12.0

### Patch Changes

- Updated dependencies
- Updated dependencies [36e616a]
- Updated dependencies [30a59f5]
- Updated dependencies [b9ab62b]
  - @plurnk/plurnk-contracts@14.12.0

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

## 14.9.1

No changes in this release.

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

## 14.8.0

### Minor Changes

- f0bd571: Erase the retired `...` composer sigil, add shared `/copy [code]` and `/usage`
  contracts, extend `parseModelsArgs` with `--sort` and cost bounds, export
  surface-adaptable per-verb usage tables, add session/workspace lifecycle
  completions, and export `extractOpenPaths`, `selectPendingGate`, and
  `coerceElicitationAnswer` (`#1826`, `#1828`, `#1829`).

### Patch Changes

- @plurnk/plurnk-contracts@14.8.0

## 14.7.1

No changes in this release.

## 14.7.0

### Minor Changes

- Harden socket-activated (`LISTEN_FDS=1`) hibernation quiescence and native `globalThis.WebSocket` `ErrorEvent` / `401` / `503` pre-handshake handling across Core, ACP, Schedule, and `PlurnkAcpClient` (`#1818`); add `/version` and `formatVersionReport` in `@plurnk/plurnk-client-kit` and `"model"`-tier `{§reno}` runtime CLI-wrapper normalization (`node -e`, `python3 -c`, `sh -c`) in `@plurnk/plurnk-parser` (`#1821`); add `--include-live` and `--test-witness` live-tier witness linkage to `@plurnk/plurnk-spec-check` and subprocess `NODE_V8_COVERAGE` aggregation (`#1819`); and consolidate the 7 VM claims into `ARCHITECTURE.md` (`#1816`).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.7.0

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

## 14.5.0

### Minor Changes

- 6678527: Project honest `exhausted` state across settled `"once"` and active
  `VALUE=DATE` schedules, add first-class `status` and `exhausted` filters on
  `schedule` `list`, and support opt-in `ephemeral: true` automatic retirement
  (retaining completed `VALUE=DATE` calendar obligations until end-of-day
  midnight) (#1805).

### Patch Changes

- Updated dependencies [6678527]
  - @plurnk/plurnk-contracts@14.5.0

## 14.4.0

### Patch Changes

- Updated dependencies [5108631]
- Updated dependencies [d67ddc6]
  - @plurnk/plurnk-contracts@14.4.0

## 14.3.0

### Minor Changes

- - **Multi-Role Principal Attenuation, Monotonic Disable & Scoped Session Overview:** Project multi-role principal capabilities and per-request scope attenuation (#1795), filter `session/list` and `workspace.sessions` by session capability ceiling (#1795), and enforce monotonic Functionality `disable` ceilings across `service`, `workspace`, and `session` scopes for both client actions and model tools (#1798).
  - **Settled `op.exec` Streams, `!` vs `!!` Composer Sigils & Client-Kit Parity:** Settle non-detached `op.exec` runtime execution streams in `@plurnk/plurnk-acp` via shared `@plurnk/plurnk-contracts` `resolveExecutionStreamTarget` and `summarizeExecutionChannels` helpers (fixing `/sh/sh/` prefix doubling on scheduled `plurnk.sh` steps, #1800), split passive `! <command>` vs turn-submitting `!! <command>` (`formatShellTurnPrompt`) in `@plurnk/plurnk-client-kit` (#1800), and add MCP fence/server expression parity, HTTP/persona flags, `/actors`, and `/read` & `/find` URI helpers (#1796).
  - **Non-Exclusive Schedule Gate, `/share` Streaming, PCRE Flag RENO & Standards/HTML Fixes:** Serialize snapshot-free `schedule` mutations without `#workspaceGate` turn exclusivity (#1797), release `/share` generation leases before streaming (#1794), RENO-lower leading PCRE inline flags in unslashed `find`/`read` matchers (#1784), honor HTTP `Content-Type` charsets via WHATWG `TextDecoder` (#1789), complete `jsdom` HTML-to-Markdown word-boundary handling (#1787, #1788), and update `@agentclientprotocol/sdk` (`^2.16.1`), `diff` (`^10.0.1`), `exifreader` (`^4.59.0`), `glob` (`^15.0.12`), `minimatch` (`^11.0.23`), `music-metadata` (`^13.6.5`), and `@opencode-ai/models` (`^0.0.176`) (#1790, #1793, #1795, #1800).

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

- - **Agentic Operating Environment Tenancy, SCIM 2.0 Actors & Local Operator WAG:** Add 3-role tenancy isolation (`workspace`, `actor`, `steward`), monotonic session capability-scope ceilings (`sessions_capability_scope_monotonic`, SQLite migration `042`), SCIM 2.0 actor profile claims and `mergeScimActorProfile`, causal `targetActor` gate isolation, embedded `PlurnkActorSession` / application SDK helpers, and IdP-free local operator WAG token assertions (#687, #688, #691, #695, #697, #698, #699, #700).
  - **Unified RFC 5545 / RFC 8984 Obligations, Event Triggers & Cold Outcomes:** Extend `schedule` with RFC 5545 `VALUE=DATE` / bare `DTSTART` calendar rules (`@plurnk/plurnk-schedule/rules` and `scheduleEnvDefaults`), RFC 8984 Task obligations (`review`/`done`/`fail`/`due` transitions), declarative `on` event triggers (`plurnk.*` and `mcp.*`), unified attenuated session principal authority, and cold `FunctionalityAdapter.coldOutcomes` projections preserving dormant residency state (#693, #698, #700).
  - **Workspace `/entries` CAS, Lazy SEP-2640 MCP Skills & Peer-MCP RENO:** Add conditional `ETag` / `If-Match` workspace `/entries` CAS (`workspace:///` and `session://<name>/`), `workspace/entry-changed` and cold `session/replied` Watch parity, reply media attachments, declarative `PLURNK_MCP_<alias>_SKILLS` with lazy on-demand SEP-2640 skill asset materialization, peer-MCP RENO normalization (`<server>.<verb>` and 1-tool `## Summary` parameter signature projection), `done` RENO `text` + `data` preservation, `@agentclientprotocol/sdk` `^2.16.0` (`schema-v2.0.0-beta.9` Token Usage RFD `token_usage` and `usage_update.cumulativeUsage`), and `@earendil-works/pi-ai` `1.11.0` `schema_enforcement_failed` structured-output retries (#692, #695, #696, #698, #699, #702, #703, #704).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.1.0

## 14.0.0

### Major Changes

- - **Breaking — `@plurnk/plurnk-client-kit` Extraction & `13.0.0` SQLite Support Floor:** Extract DOM-safe interactive slash, schedule, and family command parsers/formatters, browser OAuth 2.1 PKCE helpers, SSE watch/notification stores, and session UI projections from `@plurnk/plurnk-contracts` into `@plurnk/plurnk-client-kit` (`#684`), and re-found the SQLite migration baseline at the `13.0.0` terminal schema (`041_baseline.sql`, schema version `41`; `13.0.0` databases open seamlessly in place while pre-`13.0.0` databases must migrate through `13.x` first, `#686`). Upgrade `@plurnk/plurnk-service`, `@plurnk/plurnk`, and `@plurnk/plurnk-web` to `14.0.0` together.
  - **Reflective Emission Normalization (RENO) & Multi-Edit Lowering:** Codify and enforce Reflective Emission Normalization across `MANIFESTO.md`, `plurnk-parser/SPEC.md`, and `audit:reno` (`#682`, `#683`), normalizing post-training multi-edit tool names (`multi_edit`, `edit_file`, `str_replace_editor`, `apply_edits`, `write_file`), top-level `edit([...])` arrays, hunk array aliases (`Edits`, `changes`, `replacements`, `hunks`, `operations`), cross-file per-item `path`s, `old_str`/`new_str`/`replace_all: true`, mutating `"N,-N"` and 3-mark truncated insert ranges, runtime discovery probes (`plurnk` `describe`/`help`/`list`/`glob`), scheme-miss URIs, and non-HTTP `headers` pagination shorthands into canonical `mcp` operations (`#680`, `#681`, `#683`).
  - **`CRLF` Line-Ending Preservation, Turn-0 `edit` Teaching & Core Organ Decomposition:** Preserve uniform `\r\n` and `\r` line separators across multi-line whole-line and zero-width column-1 edits in `Slicer`, teach canonical `1,1,1,1` insert coordinates and multi-hunk `edits: [...]` batching on the Turn-0 `edit` tool summary (`#680`), and decompose `plurnk-core/src/` into explicit domain subdirectories (`observe`, `sql`, `config`, `content`, `launch`, `teaching`, `session`, `schemes`, `packet`, `loop`, `evidence`, `server`) with boundary enforcement (`#685`).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.0.0
