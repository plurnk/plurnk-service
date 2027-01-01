# @plurnk/plurnk-personas

## 14.12.1

No changes in this release.

## 14.12.0

### Patch Changes

- Updated dependencies [9d21f2e]
  - @plurnk/plurnk-meta@14.12.0
  - @plurnk/plurnk-agent-skills@14.12.0

## 14.11.0

### Patch Changes

- @plurnk/plurnk-agent-skills@14.11.0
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
  - @plurnk/plurnk-agent-skills@14.10.0
  - @plurnk/plurnk-meta@14.10.0

## 14.9.1

No changes in this release.

## 14.9.0

### Patch Changes

- @plurnk/plurnk-agent-skills@14.9.0
  - @plurnk/plurnk-meta@14.9.0

## 14.8.0

### Patch Changes

- @plurnk/plurnk-agent-skills@14.8.0
  - @plurnk/plurnk-meta@14.8.0

## 14.7.1

No changes in this release.

## 14.7.0

### Patch Changes

- @plurnk/plurnk-agent-skills@14.7.0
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

- @plurnk/plurnk-agent-skills@14.6.0
  - @plurnk/plurnk-meta@14.6.0

## 14.5.0

### Patch Changes

- Updated dependencies [4cf45ec]
  - @plurnk/plurnk-meta@14.5.0
  - @plurnk/plurnk-agent-skills@14.5.0

## 14.4.0

### Patch Changes

- @plurnk/plurnk-agent-skills@14.4.0
  - @plurnk/plurnk-meta@14.4.0

## 14.3.0

### Patch Changes

- @plurnk/plurnk-agent-skills@14.3.0
  - @plurnk/plurnk-meta@14.3.0

## 14.2.0

### Patch Changes

- @plurnk/plurnk-agent-skills@14.2.0
  - @plurnk/plurnk-meta@14.2.0

## 14.1.0

### Minor Changes

- - **Agentic Operating Environment Tenancy, SCIM 2.0 Actors & Local Operator WAG:** Add 3-role tenancy isolation (`workspace`, `actor`, `steward`), monotonic session capability-scope ceilings (`sessions_capability_scope_monotonic`, SQLite migration `042`), SCIM 2.0 actor profile claims and `mergeScimActorProfile`, causal `targetActor` gate isolation, embedded `PlurnkActorSession` / application SDK helpers, and IdP-free local operator WAG token assertions (#687, #688, #691, #695, #697, #698, #699, #700).
  - **Unified RFC 5545 / RFC 8984 Obligations, Event Triggers & Cold Outcomes:** Extend `schedule` with RFC 5545 `VALUE=DATE` / bare `DTSTART` calendar rules (`@plurnk/plurnk-schedule/rules` and `scheduleEnvDefaults`), RFC 8984 Task obligations (`review`/`done`/`fail`/`due` transitions), declarative `on` event triggers (`plurnk.*` and `mcp.*`), unified attenuated session principal authority, and cold `FunctionalityAdapter.coldOutcomes` projections preserving dormant residency state (#693, #698, #700).
  - **Workspace `/entries` CAS, Lazy SEP-2640 MCP Skills & Peer-MCP RENO:** Add conditional `ETag` / `If-Match` workspace `/entries` CAS (`workspace:///` and `session://<name>/`), `workspace/entry-changed` and cold `session/replied` Watch parity, reply media attachments, declarative `PLURNK_MCP_<alias>_SKILLS` with lazy on-demand SEP-2640 skill asset materialization, peer-MCP RENO normalization (`<server>.<verb>` and 1-tool `## Summary` parameter signature projection), `done` RENO `text` + `data` preservation, `@agentclientprotocol/sdk` `^2.16.0` (`schema-v2.0.0-beta.9` Token Usage RFD `token_usage` and `usage_update.cumulativeUsage`), and `@earendil-works/pi-ai` `1.11.0` `schema_enforcement_failed` structured-output retries (#692, #695, #696, #698, #699, #702, #703, #704).

### Patch Changes

- Updated dependencies [4f5f549]
  - @plurnk/plurnk-meta@14.1.0
  - @plurnk/plurnk-agent-skills@14.1.0

## 14.0.0

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.0.0
  - @plurnk/plurnk-schemes@14.0.0
  - @plurnk/plurnk-agent-skills@14.0.0
  - @plurnk/plurnk-meta@14.0.0
  - @plurnk/plurnk-modules@14.0.0

## 13.0.0

### Patch Changes

- @plurnk/plurnk-agent-skills@13.0.0
  - @plurnk/plurnk-contracts@13.0.0
  - @plurnk/plurnk-meta@13.0.0
  - @plurnk/plurnk-modules@13.0.0
  - @plurnk/plurnk-schemes@13.0.0

## 1.3.0

### Minor Changes

- d4ebe0a: Add `PLURNK_PERSONA` cascade default selector for new root sessions
  (`host -> service -> workspace -> session`) and include resolved `detail.body`
  on active workspace `personas` list projections (#1703).

## 1.2.4

### Patch Changes

- Overhaul model-facing reference documentation under `MODEL_DOC_STYLE.md` (`#1701`) and ship package-level `MIT` `LICENSE` files (`#1693`).

## 1.2.3

### Patch Changes

- Eradicate `404` and state/policy recovery bloviation (`FILE_MISS_RECOVERY`), tier-match parser working forms (`mcp(...)` vs `<server>.<tool>(...)`), separate `Notice.directive` from `Notice.message`, and eliminate `title` + `detail` stuttering (`#1690`), classify deterministic provider/skill/HTTP permafails (`retryable: false`) and strip internal operator recovery mechanics and host paths from model-facing diagnostics (`#1675`), and refresh `@opencode-ai/models` (`0.0.158`), `glob` (`^15.0.2`), and `music-metadata` (`^13.1.0`) (`#1677`, `#1680`).

## 1.2.2

### Patch Changes

- Updated dependencies [be6b390]
- Updated dependencies [5ca1f2b]
- Updated dependencies [bca4b01]
- Updated dependencies [17b3518]
- Updated dependencies [ea75954]
  - @plurnk/plurnk-contracts@12.0.0
  - @plurnk/plurnk-meta@4.2.0
  - @plurnk/plurnk-schemes@4.0.0

## 1.2.1

### Patch Changes

- Trim duplicate `{}` summary prose and use shape-neutral placeholder examples in `personas` and `personas.md` (#1611).

## 1.2.0

### Minor Changes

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

- eb0293a: Advertise per-family Functionality scopes (`policy.familyScopes`), retire
  `service.schedule.*` and `service.members.*` as workspace-only families, add
  `models.providers` and `config/changed` discrete notifications for live
  provider onboarding, and isolate MCP `${NAME}` expansion from daemon provider
  credentials and `PLURNK_*` secrets (#1588).
- 9d04649: Bound transient in-memory caches and reclaim memory on workspace cooling and
  retention sweeps: evict `MembershipMaterialization` settled-stat caches and run
  `PRAGMA shrink_memory` in `WorkspaceResidency` and `Retention`, LRU-bound
  cold-workspace persona reads and `llms.txt` origin attempts, evict archived or
  empty workspaces from `Scheduler` RAM, clean up `#configurationNotices` on MCP
  teardown, switch `_search-exclusion` to a single-entry cache, and add a
  repeatable `npm run bench:memory` footprint benchmark (#1579).
- Updated dependencies [eb0293a]
- Updated dependencies [12055f7]
- Updated dependencies [9319f97]
- Updated dependencies [1f24586]
- Updated dependencies [3d53337]
  - @plurnk/plurnk-contracts@11.0.0

## 1.1.0

### Minor Changes

- 8032dbd: Enforce unified physical `realpath` containment for local project-scoped skill
  and persona sources (`path-containment.ts` in `@plurnk/plurnk-meta`), and
  advertise registered Functionality `families` in `daemonPolicy()` (#1567, #1569).

### Patch Changes

- Updated dependencies [f4c6ae9]
- Updated dependencies [8032dbd]
  - @plurnk/plurnk-meta@4.1.0

## 1.0.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-service/issues).

### Major Changes

- Initial release: workspace persona discovery (`PERSONA.md`), Functionality
  family (`workspace.personas.*`), and `persona://` resource trees over shared
  `@plurnk/plurnk-agent-skills` primitives (`#1559`).
- Dependencies:
  - `@plurnk/plurnk-agent-skills@^2.1.0`
  - `@plurnk/plurnk-meta@^4.0.0`
  - `@plurnk/plurnk-contracts@^10.0.0`
  - `@plurnk/plurnk-modules@^5.0.0`
  - `@plurnk/plurnk-schemes@^3.0.0`
