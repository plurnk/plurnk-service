---
"@plurnk/plurnk-service": patch
---

Project concise `<mimetype>, <N> bytes` Markdown summaries on default-channel
patternless binary `read`s instead of vertical hex octets, and guard explicit
`#bytes` / byte-range windows against `PLURNK_MIMETYPES_BINARY_INPUT_MAX_BYTES`
and `{§tokenomics}` token ceilings before reading `ByteSource` bytes (#1891).
