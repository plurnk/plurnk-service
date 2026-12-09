---
"@plurnk/plurnk-service": minor
---

Serve immutable host-owned read-only projections (`skill://plurnk/**`,
including installed `@plurnk/*` `SPEC.md` and `.d.ts` declarations plus prebuilt
FTS5 and symbol indexes) from a rebuildable, host-shared, read-only SQLite
cache (`$XDG_CACHE_HOME/plurnk/host.db`, overridable via
`PLURNK_SERVICE_HOST_CACHE_DB`, prebuildable offline via
`plurnk-service host-cache`) excluded from tenant storage quotas, evict legacy
tenant `skill://plurnk/**` rows during startup storage preparation on upgraded
databases, and evict cold reproducible search `derivations` under quota pressure
(before aggressive stream trimming or `507`) with transparent on-demand
re-derivation for `~` and `&` queries while keeping unlimited workstations eager
(#1712).
