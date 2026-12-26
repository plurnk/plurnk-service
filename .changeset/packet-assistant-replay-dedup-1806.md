---
"@plurnk/plurnk-service": patch
"@plurnk/plurnk-providers": patch
---

Intern per-turn `assistantReplay` entries into content-addressed `contents` via
`turn_assistant_replays` (`043_content_addressed_assistant_replay.sql`) to
eliminate $O(N^2)$ inline `turns.packet` signature duplication, and filter
`RequestPacket.assistantReplay` to the active target model's `(api, provider,
model)` while preserving round-trip replay across model switches (#1806).
