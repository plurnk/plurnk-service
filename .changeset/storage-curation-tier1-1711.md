---
"@plurnk/plurnk-service": minor
---

Compact FTS5 delete tombstones during storage reclamation, allow `plurnk.kill`
to delete already-terminated `exec:///` entries and surface settled `exec:///`
outputs in `largest`, confine model `plurnk.storage` `delete_session` and
model-facing `largest` sessions strictly to quiescent descendants (own children
and forks), and avoid SQLite entry materialization on path-only
`ResourceTreeScheme` `find` queries (#1711).
