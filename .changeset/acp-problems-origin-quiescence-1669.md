---
"@plurnk/plurnk-contracts": minor
"@plurnk/plurnk-acp": minor
"@plurnk/plurnk-service": minor
---

Unwrap ACP JSON-RPC `RequestError.data` (`data.problem ?? data`) in
`Problems.fromError()`, emit causal `originMessageId` and `workspaceId` on live
and replayed `agent_message_chunk` `_meta.plurnk` updates, and exempt passive
`session.reference.read` lookups from resetting daemon `idleSince` (#1669).
