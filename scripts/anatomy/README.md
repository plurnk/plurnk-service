# Anatomy tools

Deterministic AST inspection and mechanical class-extraction scripts. Every script fails hard on shapes it cannot prove safe.

| Script | Input | Output / effect |
| --- | --- | --- |
| `class-members.mjs <file.ts> [count]` | Source file | Top-level declarations and class members with line spans, largest first. |
| `member-deps.mjs <file.ts> [minLines]` | Class file (4-space indent) | Private fields and methods touched by each member `>= minLines` lines. |
| `extract-class.mjs <spec.json>` | Extraction spec JSON | Writes `newFile` and rewrites `file` with constructor injection and delegates. |
| `SPEC=spec.json carry-or-share.mjs <shared.ts> <doc> <const>...` | Extraction spec + origin | Moves exclusive top-level `const`s into `carryConsts` and shared ones into `<shared.ts>`. |
| `strip-unused-imports.mjs <file.ts>...` | Source files | Removes import specifiers unused outside imports and comments. |
| `spec-tag-inventory.mjs` | Working tree `SPEC.md` + sources | Lists declared `§tag`s, citation sites, and uncited declarations. |
| `harness-usage.mjs [--suites]` | `plurnk-core/test/intg` | Maps integration harness exports to consuming test suites. |

## `extract-class.mjs` rules

| Aspect | Contract |
| --- | --- |
| Spec shape | `{ file, origin, newClass, newFile, instanceField, members, carryConsts?, doc }` (rerun cleanly by restoring `file` and deleting `newFile`). |
| Constructor injection | Injects read origin fields, bound method callbacks, `Origin.name` statics, and `new X<...>()` state fields (moved when exclusive, shared when used by both). |
| Delegation & statics | Moved public members leave 2-line delegates in `origin`; pure dependency-free static cuts emit a static class with no `instanceField`. |
| Refusals | Refuses static cuts needing instance helpers, `extends` / undeclared `this.*` access, unlisted top-level `const`s, and `newClass` collisions with imported types. |
