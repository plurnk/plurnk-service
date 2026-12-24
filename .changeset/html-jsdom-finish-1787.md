---
"@plurnk/plurnk-mimetypes-text-html": patch
---

Finish the `jsdom` readable-projection migration: one inert window per page
with a discarded console (fetched pages' malformed CSS no longer writes to
daemon stderr), no dead `linkedom`-era branches, and head-only pages answer
no projection. Inline marks and links keep edge whitespace outside their
delimiters so adjacent words never fuse (`foo<em> bar</em>` → `foo *bar*`)
(#1787, #1788).
