---
"@plurnk/plurnk-acp": patch
"@plurnk/plurnk-mcp": patch
"@plurnk/plurnk-modules": patch
"@plurnk/plurnk-service": patch
---

Support optional client-only `secrets` on `service.mcp.{add,replace}` and
`workspace.mcp.{add,replace}` staged into initial connection preparation before
committing to `SecretStore`, eliminating cold-preparation `502` failures when
adding `${SECRET}`-parameterized MCP servers while keeping `secrets` excluded
from `McpServerDefinition`, SQLite, and model-originated `plurnk.mcp`
operations (#1661).
