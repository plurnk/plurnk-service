---
"@plurnk/plurnk-mimetypes-text-markdown": patch
"@plurnk/plurnk-models": patch
"@plurnk/plurnk-service": patch
---

Include the single-line compact `ToolInputSchema.asideNote` parameter signature
in single-tool runtime `## Summary` witnesses so Turn-0 `find(mcp:///*.md)`
rows expose optional parameters on 1-tool MCP servers such as Plurnk `/mcp`
`send`, and update `marked` (`^18.4.4`) and `@opencode-ai/models` (`^0.0.173`)
(#703).
