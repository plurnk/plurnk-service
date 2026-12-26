---
"@plurnk/plurnk-service": patch
"@plurnk/plurnk-acp": patch
---

Atomically delete `session://<name>/*` entries across the deleted session
subtree on `deleteSession`, and enforce cross-session capability confinement on
absent or higher-privilege `session://<other>/<path>` targets across model
dispatch, non-text/shrinking `writeEntry`, and HTTP `/entries` (#1807).
