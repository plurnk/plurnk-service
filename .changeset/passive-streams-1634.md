---
"@plurnk/plurnk-contracts": major
"@plurnk/plurnk-schemes": major
"@plurnk/plurnk-mimetypes": minor
"@plurnk/plurnk-acp": minor
"@plurnk/plurnk-mcp": minor
"@plurnk/plurnk-service": major
---

Add producer-owned Passive Streams (`stream.append`, `stream.close`, continuous
MCP resource watches, and coalesced `{§env-delta}` updates), retire the static
SQLite content length ceiling, and replace single-cell stream buffers with
line-segmented SQLite forever streams (`entry_channel_segments`) with FIFO head
rotation (#1634).
