---
"@plurnk/plurnk-digest": patch
"@plurnk/plurnk-service": patch
---

Treat completed non-terminal `status = 102` turns (`completed_at != null`) as
settled in `Atif.project` (`extra.partial: false`), omit `ops://` program text
echo from `AtifStep.message` on tool-call turns, and resolve the default
`agent.version` dynamically from `@plurnk/plurnk-digest`'s `package.json`
(#1834, #1835).
