---
"@plurnk/plurnk-acp": patch
---

Isolate per-session ACP owner interactivity across sibling sessions and
concurrent control peers, and forward and preserve `tools` in
`PlurnkAcpClient` and `PlurnkActorSession` across reconnects (#1890).
