---
"@plurnk/plurnk-service": patch
---

Materialize point-in-time prefixes for actively appended member files during
`read` and `find` (preserving `409 edit-collision` until quiescent) and return
`404 entry-not-found` instead of `404 channel-not-found` on absent channel-less
file markers (#1892).
