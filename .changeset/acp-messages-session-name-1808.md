---
"@plurnk/plurnk-acp": patch
---

Resolve the target session's canonical name in
`GET /acp/<workspace>/<session>/messages` instead of falling back to
`<workspaceId>#session1`, preserving client `messageId` extraction and
preventing duplicate user messages on non-`session1` sessions (#1808).
