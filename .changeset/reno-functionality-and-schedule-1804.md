---
"@plurnk/plurnk-parser": patch
"@plurnk/plurnk-service": patch
---

Canonicalize named Functionality RENO reflection to `"alias"`, normalize
`plurnk.<family>` `action` envelopes and `plurnk.schedule` one-shot `on.due` /
temporal / `self` / title-slug forms, ignore `yield_time_ms` on standalone
executors, and strip vacuous `reply: false` / `wake: true` on model-tier `send`
to explicit `message://` and `acp://` targets (#1804).
