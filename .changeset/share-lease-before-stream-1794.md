---
"@plurnk/plurnk-service": patch
---

Release `/share`'s single-flight generation lease once snapshot/digest worker
generation completes (before streaming response bytes) so sequential `/share`
requests cannot collide with a trailing file-stream EOF close and return a
spurious `503 share-busy`.
