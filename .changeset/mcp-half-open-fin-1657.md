---
"@plurnk/plurnk-mcp": patch
"@plurnk/plurnk-service": patch
---

Abort in-flight Streamable HTTP `/mcp` exchanges when a client closes its TCP
write side (`FIN` under Node `http.Server` `allowHalfOpen`) before response
headers are sent, and flush graceful `subscriptions/listen` completion frames
on `McpServerModule.close()` before terminating remaining exchanges (#1657).
