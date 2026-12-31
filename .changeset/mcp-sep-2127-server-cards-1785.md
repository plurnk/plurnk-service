---
"@plurnk/plurnk-mcp": minor
"@plurnk/plurnk-service": patch
---

Implement SEP-2127 MCP Server Cards (`GET /mcp[/<workspace>[/<session>]]/server-card`)
and AI Catalog (`GET /.well-known/ai-catalog.json`), plus outbound Server Card
and AI Catalog host discovery with same-origin HTTPS `extensionsInfo` security
enforcement (#1785).
