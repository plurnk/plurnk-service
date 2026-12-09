---
"@plurnk/plurnk-contracts": minor
"@plurnk/plurnk-service": minor
"@plurnk/plurnk-digest": patch
---

Add migration `039_log_recycle_bin.sql` and a model-invisible hidden recycle bin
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
