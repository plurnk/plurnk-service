---
"@plurnk/plurnk-contracts": minor
"@plurnk/plurnk-acp": minor
---

Ship runtime-neutral `NotificationsClient` (`parseSseByteStream`, `buildNotificationsUrl`,
live `WatchState` reduction, `Last-Event-ID` replay, `401` refresh, and `?passive=1`
`service/hibernating` pause/wake) in `@plurnk/plurnk-contracts` and `PlurnkAcpClient`
(`PermissionGateController`, `ElicitationGateController`, Streamable HTTP + WebSocket
`?passive=1` transports, typed `_plurnk/action` calls, `ensureSession`, and reconnect
`_plurnk_cursor` delta replay) in `@plurnk/plurnk-acp/client` (#1638).
