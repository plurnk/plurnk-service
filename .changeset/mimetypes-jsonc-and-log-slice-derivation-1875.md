---
"@plurnk/plurnk-contracts": patch
"@plurnk/plurnk-mimetypes": patch
"@plurnk/plurnk-mimetypes-application-json": patch
"@plurnk/plurnk-service": patch
---

Classify standard JSONC configuration files (`tsconfig.json`,
`tsconfig.*.json`, `jsconfig*.json`, `.vscode/*.json`, `.devcontainer/*.json`,
`.zed/*.json`, `biome.json`, `turbo.json`, `.eslintrc*`, `.prettierrc*`,
`.babelrc*`, etc.) as `application/jsonc` and derive partial or folded textual
`log://` excerpts under `text/plain` (#1875).
