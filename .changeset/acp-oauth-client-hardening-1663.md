---
"@plurnk/plurnk-acp": patch
"@plurnk/plurnk-contracts": patch
"@plurnk/plurnk-service": patch
---

Send `_plurnk/action` target routing hints on the top-level action envelope in
`PlurnkAcpClient.action()` while stripping non-schema target keys on
workspace/session module actions, expose client connection/handler lifecycle
seams and optional server peer metadata on `@plurnk/plurnk-acp`, bound
`BrowserOAuthClient` HTTP and Web Lock waits under `timeoutMs` with isolated
caller `AbortSignal` handling, and support dotted skill names in
`buildPromptBlocks()` (#1663).
