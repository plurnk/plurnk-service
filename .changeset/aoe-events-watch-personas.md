---
"@plurnk/plurnk-contracts": minor
"@plurnk/plurnk-personas": minor
"@plurnk/plurnk-mcp": minor
"@plurnk/plurnk-client-kit": minor
"@plurnk/plurnk-acp": minor
"@plurnk/plurnk-service": minor
---

Support actor-attributed application event turns (`_meta.plurnk.kind: "event"`,
`_meta.plurnk.source`, `actorSession.sendEvent`) without fabricating `"user"`
chat bubbles, expose DOM-safe passive `/notifications` Watch helpers
(`client.watch`, `client.schedule.watch`) on `PlurnkAcpClient`, and support
optional `title` and `metadata` on `PERSONA.md` and `personas.*`
(#1812, #1813, #1814).
