---
"@plurnk/plurnk-service": patch
"@plurnk/plurnk-mimetypes-audio": patch
---

Bound `kind: "event"` arrivals (`attrs.event: true`) with `BodyPreview` and
`meta.event: true` in packet rows while preserving lossless `log:///` and
`message://` reads (#1824), resolve `skill://`, `workspace:///`, and `/files`
HTTP downloads across `.svg` and non-handler media extensions via
`mimetypeForExtension` without mutating VM `text/markdown` channels (#1825),
and update `music-metadata` to `^13.10.0`.
