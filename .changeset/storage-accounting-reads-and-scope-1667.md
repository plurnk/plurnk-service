---
"@plurnk/plurnk-acp": patch
"@plurnk/plurnk-service": patch
---

Ensure `service.storage.status`, `storage:///`, and `plurnk.storage` `status`
execute strictly read-only (`readOnly: true`), stop triggering emergency stream
segment trimming from `StorageAccounting.status()` on `pressure` or content
deletion, and scope workspace-quota emergency stream head-segment rotation to
the breached `workspaceId` so unrelated workspaces retain their stream history
(#1667).
