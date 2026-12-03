---
"@plurnk/plurnk-contracts": major
"@plurnk/plurnk-mcp": minor
"@plurnk/plurnk-acp": minor
"@plurnk/plurnk-service": major
---

Complete pre-v11 consumer integration capabilities: passive cold-wake linger
(`PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC`), discrete `service/hibernating` Watch
notifications, Unix domain socket listening (`PLURNK_SOCKET`, `--socket`,
`AF_UNIX` `LISTEN_FDS=1`, and `EX_TEMPFAIL` `75` on `EADDRINUSE`), service-tier
provider credential scope isolation, shared contract and MCP URI helpers, ACP
media attachment filename/extension preservation, causal `originMessageId`
propagation across replies and gates, durable `session.reference.*` ACP actions
with `workspaceId` on `session/replied`, and `?passive=1` `service.storage.status`
quiescence exemption (#1636, #1637, #1639, #1640, #1641, #1642, #1643, #1644, #1645).
