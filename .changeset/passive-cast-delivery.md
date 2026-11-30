---
"@plurnk/plurnk-contracts": minor
"@plurnk/plurnk-parser": minor
"@plurnk/plurnk-acp": minor
"@plurnk/plurnk-meta": minor
"@plurnk/plurnk-service": minor
---

Add non-obligating passive (`reply: false`) and active cast (`reply: false,
wake: true`) message delivery across `plurnk.send`, `ApplicationPort.runLoop`,
and ACP `session/prompt` (`_meta.plurnk`) (#1615).
