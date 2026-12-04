---
"@plurnk/plurnk-parser": patch
"@plurnk/plurnk-service": patch
---

Coerce bare `SESSION_NAME` `target` values on model-tier `work` and `fork`
calls alongside non-empty prompts to `session://<name>` URIs (#1655).
