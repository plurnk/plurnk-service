---
"@plurnk/plurnk-contracts": minor
"@plurnk/plurnk-service": minor
---

Expose authenticated read-only `GET /share` (`?format=sqlite|digest-tar` and
optional `?workspaceId=<id>` / `?workspace=<name>`, rejecting `format=sqlite`
with workspace scope) backed by worker-thread `VACUUM INTO` / digest `.tar.gz`
streaming (`packTarGzDirectory` / `extractTarGzStream` in
`@plurnk/plurnk-contracts/port`) with single-flight concurrency, `"http:share"`
quiescence protection, and disconnect scratch cleanup, and confine
`workspace.share` folder writes under `ProjectRootPolicy`, `FileCreationPolicy`,
and `StorageAccounting` write admission (#1666).
