---
"@plurnk/plurnk-acp": patch
"@plurnk/plurnk-service": patch
---

Preserve `PlurnkAcpClient` cursor tracking (`latestCursorId` and reconnect
`_plurnk_cursor` delta replay) when `resumeSession` or `ensureSession` attaches
using an unqualified `sessionId` (#1658).
