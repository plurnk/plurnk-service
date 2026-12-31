---
"@plurnk/plurnk-service": patch
---

Default model-session `plurnk.skills` and `plurnk.mcp` `list` and
`opt-in`/session-override selection verbs to `scope: "session"` so session
inspection and opt-in activation stay isolated from sibling sessions, and
expose `scope` in `mcp:///plurnk/{env,mcp,skills}.json` (#1883).
