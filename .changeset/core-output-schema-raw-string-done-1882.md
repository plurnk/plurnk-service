---
"@plurnk/plurnk-service": patch
---

Accept raw `done.text` strings directly when settling Open Messages whose
`outputSchema` admits strings (including numeric-looking strings under
`{ type: "string" }`), reporting real schema validation issues on string
constraint violations (#1882).
