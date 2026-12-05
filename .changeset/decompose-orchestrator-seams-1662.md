---
"@plurnk/plurnk-acp": patch
"@plurnk/plurnk-mcp": patch
"@plurnk/plurnk-service": patch
---

Decompose >1,500-LOC orchestrator modules (`plurnk-mcp` `Module.ts`,
`plurnk-acp` `actions.ts`, and `plurnk-core` `Daemon.ts`, `service.ts`,
`Dispatcher.ts`, and `Exec.ts`) into cycle-free domain collaborators (#1662).
