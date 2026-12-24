---
"@plurnk/plurnk-schemes-http": patch
---

Honor the declared `Content-Type` `charset` parameter when decoding HTTP text
and HTML responses via Node's WHATWG `TextDecoder` (falling back to
replacement-mode UTF-8 when absent or unrecognized).
