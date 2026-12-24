---
"@plurnk/plurnk-parser": patch
---

Read unslashed `find`/`read` matchers that open with a PCRE inline modifier
group (`(?i)agy`, `(?i)gitea|forge`) as regexes: the group lifts into flags and
the call reflects as canonical `/pattern/flags` instead of falling through to a
literal glob and a silent zero-match `204` (#1784).
