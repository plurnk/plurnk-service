---
"@plurnk/plurnk-acp": minor
"@plurnk/plurnk-contracts": minor
"@plurnk/plurnk-mcp": minor
"@plurnk/plurnk-modules": minor
"@plurnk/plurnk-service": minor
---

Add `entries:read` / `entries:write` Extended Storage capability scopes separate
from host-disk `files:*`, reserve `<projectRoot>/.agents/**`, `.git/**`, and
`AGENTS*.md` mutations to `acp`, support per-workspace monotonic
`PLURNK_SERVICE_ROOTS` ceilings, wire `PLURNK_ACTORS_POLICY` through
`ModuleSetupSeam.readWorkspaceConfigKey` with `client.actors.setPolicy`, and
enforce fail-closed session capability confinement on `PlurnkActorSession`
(`delegateActor: true`) (#1799, #1803).
