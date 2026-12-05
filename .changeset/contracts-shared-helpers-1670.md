---
"@plurnk/plurnk-contracts": minor
"@plurnk/plurnk-acp": patch
"@plurnk/plurnk-mcp": patch
"@plurnk/plurnk-mimetypes": patch
"@plurnk/plurnk-schemes": patch
"@plurnk/plurnk-schemes-http": patch
"@plurnk/plurnk-service": patch
---

Export browser-safe IEC storage formatters (`formatBytes`, `parseStorageSummary`,
`formatStorageStatusReport`, `formatStorageReclaimReport`), MCP resource URI
helpers (`buildMcpResourceUri`, `resourcePath`), and parameter-stripping MIME
taxonomy / media suffix helpers (`classifyMimetype`, `extensionForMimetype`,
`mimetypeForExtension`) from `@plurnk/plurnk-contracts`, export streaming
`AF_UNIX` `createUnixSocketFetch` from `@plurnk/plurnk-contracts/port`, and
align default `PLURNK_SCHEMES_HTTP_USER_AGENT` to
`"Plurnk/1.0 (+https://plurnk.xyz)"` (#1670).
