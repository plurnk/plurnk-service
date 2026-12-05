---
"@plurnk/plurnk-meta": minor
"@plurnk/plurnk-contracts": minor
"@plurnk/plurnk-schemes-http": minor
"@plurnk/plurnk-mcp": minor
"@plurnk/plurnk-service": minor
---

Add dial-time `createPublicLookup` DNS-rebinding protection, `HTTPS_ONLY`
scheme guards (`PLURNK_SCHEMES_HTTP_HTTPS_ONLY`, `PLURNK_MCP_HTTPS_ONLY`),
streaming response and WebSocket frame bounds
(`PLURNK_SCHEMES_HTTP_MAX_RESPONSE_BYTES`, `PLURNK_MCP_MAX_RESPONSE_BYTES`),
outbound HTTP/WS timeouts and concurrency caps
(`PLURNK_SCHEMES_HTTP_MAX_CONCURRENT`), `PLURNK_MCP_HOSTS`, and `ConfigPolicy`
host-confinement floors (#1668).
