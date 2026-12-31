---
"@plurnk/plurnk-contracts": patch
"@plurnk/plurnk-parser": patch
---

Normalize model-tier timed `plurnk.schedule` non-URI/non-glob `on` reminder
strings to `prompt`, and normalize model-tier JSONPath `.{k1,k2}` /
`..{k1,k2}` brace projections to RFC 9535 `['k1','k2']` unions (#1880).
