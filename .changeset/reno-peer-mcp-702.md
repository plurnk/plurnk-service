---
"@plurnk/plurnk-parser": minor
"@plurnk/plurnk-service": patch
---

Normalize unregistered model-tier `<server>.<verb>` URI-scheme-matched
retrieval/data calls (`<server>://...` and `mcp:///<server>...`) and external
MCP server `mcp` / cold introspection probes (`describe`, `help`, `tools`,
empty `list`) into canonical `plurnk.*` operations under RENO without shadowing
registered server tools or guessing bare relative paths (#702).
