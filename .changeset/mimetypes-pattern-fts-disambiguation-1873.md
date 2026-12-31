---
"@plurnk/plurnk-mimetypes": minor
"@plurnk/plurnk-parser": minor
"@plurnk/plurnk-service": patch
---

Disambiguate model-tier `$identifier` literals from RFC 9535 JSONPath, fall
back cleanly on backslash-escaped metacharacters and non-expansion `{` braces
in unprefixed literal/glob patterns, and quote `::` / trailing-colon /
backslash-escaped-paren tokens in `~` FTS5 queries (#1873).
