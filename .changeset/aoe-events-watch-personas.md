---
"@plurnk/plurnk-contracts": minor
"@plurnk/plurnk-personas": minor
"@plurnk/plurnk-mcp": minor
"@plurnk/plurnk-client-kit": minor
"@plurnk/plurnk-acp": minor
"@plurnk/plurnk-service": minor
---

Support actor-attributed application event turns (`_meta.plurnk.kind: "event"`,
`_meta.plurnk.source`, `actorSession.sendEvent`, silent `done()` settlement, and
post-`303` `waitForReply: false` provisional `thinking` state), expose DOM-safe
passive `/notifications` Watch helpers (`client.watch`, `client.schedule.watch`,
`GET /notifications?cwd=`, and reachability-gated hibernation wake) on
`PlurnkAcpClient`, and add `PERSONA.md` `title`/`metadata`, cold
`workspace.personas.list` detail hydration, `client.personas`, and
participant-safe `workspace.personas.profiles` (`PersonaProfile`)
(#1812, #1813, #1814).
