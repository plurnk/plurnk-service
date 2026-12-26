---
"@plurnk/plurnk-contracts": patch
"@plurnk/plurnk-parser": patch
"@plurnk/plurnk-schedule": patch
"@plurnk/plurnk-service": patch
---

Canonicalize named Functionality RENO reflection to `"alias"`, normalize
`plurnk.<family>` `action` envelopes, `plurnk.schedule` one-shot `on.due` /
temporal / `self` / title-slug forms, whitespace-padded model-tier option keys,
and repeated or mid-pattern PCRE `(?ims)` regex modifiers, anchor model-turn
schedule first-arming cursors to turn initiation (`initiatedAt`), ignore
`yield_time_ms` on standalone executors, and strip vacuous `reply: false` /
`wake: true` on model-tier `send` to explicit `message://` and `acp://` targets
(#1804).
