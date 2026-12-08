---
"@plurnk/plurnk-service": minor
"@plurnk/plurnk-schemes": patch
---

Compact FTS5 delete tombstones during storage reclamation (`optimize` on forced
or pressured sweeps, bounded `merge` on routine sweeps), govern `plurnk.kill`
on `exec:///` by address granularity (whole address stops live streams or
returns `204` on terminated streams leaving output readable; `#channel`,
`range`, or `pattern` deletes or trims terminated output and surfaces settled
channels in `largest`), confine model `plurnk.storage` `delete_session` and
model-facing `largest` sessions strictly to quiescent descendants (own children
and forks), and avoid SQLite entry materialization (and omit unknown folder
weights) on path-only `ResourceTreeScheme` `find` queries (#1711).
