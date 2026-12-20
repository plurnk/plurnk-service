# @plurnk/plurnk-client-kit

## 14.0.0

### Major Changes

- - **Breaking — `@plurnk/plurnk-client-kit` Extraction & `13.0.0` SQLite Support Floor:** Extract DOM-safe interactive slash, schedule, and family command parsers/formatters, browser OAuth 2.1 PKCE helpers, SSE watch/notification stores, and session UI projections from `@plurnk/plurnk-contracts` into `@plurnk/plurnk-client-kit` (`#684`), and re-found the SQLite migration baseline at the `13.0.0` terminal schema (`041_baseline.sql`, schema version `41`; `13.0.0` databases open seamlessly in place while pre-`13.0.0` databases must migrate through `13.x` first, `#686`). Upgrade `@plurnk/plurnk-service`, `@plurnk/plurnk`, and `@plurnk/plurnk-web` to `14.0.0` together.
  - **Reflective Emission Normalization (RENO) & Multi-Edit Lowering:** Codify and enforce Reflective Emission Normalization across `MANIFESTO.md`, `plurnk-parser/SPEC.md`, and `audit:reno` (`#682`, `#683`), normalizing post-training multi-edit tool names (`multi_edit`, `edit_file`, `str_replace_editor`, `apply_edits`, `write_file`), top-level `edit([...])` arrays, hunk array aliases (`Edits`, `changes`, `replacements`, `hunks`, `operations`), cross-file per-item `path`s, `old_str`/`new_str`/`replace_all: true`, mutating `"N,-N"` and 3-mark truncated insert ranges, runtime discovery probes (`plurnk` `describe`/`help`/`list`/`glob`), scheme-miss URIs, and non-HTTP `headers` pagination shorthands into canonical `mcp` operations (`#680`, `#681`, `#683`).
  - **`CRLF` Line-Ending Preservation, Turn-0 `edit` Teaching & Core Organ Decomposition:** Preserve uniform `\r\n` and `\r` line separators across multi-line whole-line and zero-width column-1 edits in `Slicer`, teach canonical `1,1,1,1` insert coordinates and multi-hunk `edits: [...]` batching on the Turn-0 `edit` tool summary (`#680`), and decompose `plurnk-core/src/` into explicit domain subdirectories (`observe`, `sql`, `config`, `content`, `launch`, `teaching`, `session`, `schemes`, `packet`, `loop`, `evidence`, `server`) with boundary enforcement (`#685`).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.0.0
