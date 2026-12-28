---
"@plurnk/plurnk-service": patch
---

Arm `SIGINT`, `SIGTERM`, and `SIGHUP` handlers before annotating `DaemonLock`
or printing the `plurnk-service acp=` readiness line so immediate post-banner
signals never hit `SIG_DFL` (`#1823`).
