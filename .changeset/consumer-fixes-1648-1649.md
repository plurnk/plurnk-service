---
"@plurnk/plurnk-service": patch
"@plurnk/plurnk-acp": patch
---

Drop live `-- INIT:` triggers referencing `log_entries` and `contents` before
rebuilding tables in migration `034_passive_streams.sql`, and wire
`projection: "messages"` and message-coordinate `_plurnk_cursor` advancement
into `PlurnkAcpClient` (#1648, #1649).
