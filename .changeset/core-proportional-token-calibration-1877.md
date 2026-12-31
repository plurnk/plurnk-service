---
"@plurnk/plurnk-service": patch
"@plurnk/plurnk-digest": patch
---

Convert `TokenCalibration` and forensic `Room` estimates by the latest settled
emission's exact rational `weight / reported` ratio so `wholeBudget` and wall
estimates scale proportionally across packet growth and `kill` curation drops
(#1877).
