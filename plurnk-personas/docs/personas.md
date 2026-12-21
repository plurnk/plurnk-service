# personas

A Persona is a reusable operating identity (`name` and `description` frontmatter, optional `model`, `effort`, `outputSchema`, `scopes`, and `visibility`, then Markdown instructions). Enabled personas appear at turn 0 as `persona://<name>/PERSONA.md`; binding a persona to a session (`work`/`fork` `persona`, `schedule` `persona`, or client session options) injects its instructions dynamically into `system-policy` alongside `session://<session>/AGENTS.md` and applies its `scopes` capability ceiling (`[]`, capability grant tokens such as `["files:read", "mcp:app"]`, or `["acp"]`) and `visibility` (`"workspace"` or `"actor"`) defaults when set.

## Where personas come from

| Source | Root | Precedence |
| --- | --- | --- |
| `project` | `<project root>/.agents/personas/<name>.md` or `<name>/PERSONA.md` | 1 (highest) |
| `plurnk` | `$XDG_CONFIG_HOME/plurnk/personas/<name>.md` or `<name>/PERSONA.md` | 2 |
| `xdg-global` | `$XDG_CONFIG_HOME/agents/personas/<name>.md` or `<name>/PERSONA.md` | 3 |
| `global` | `~/.agents/personas/<name>.md` or `<name>/PERSONA.md` | 4 |
| `system` | `$XDG_CONFIG_DIRS/{plurnk,agents}/personas/<name>.md` or `<name>/PERSONA.md` | 5 |

Environment definitions (`PLURNK_PERSONAS_<alias>`) override filesystem roots (`model`, `effort`, `outputSchema`, `scopes`, and `visibility` on a `source` definition override the file's frontmatter), and the `personas` tool or `edit` on `persona://` creates a workspace override above that:

```sh
PLURNK_PERSONA=example-persona
PLURNK_PERSONAS_example_file='{"source":"/srv/personas/example-file","scopes":["files:read"],"visibility":"actor"}'
PLURNK_PERSONAS_example_persona='{"description":"Concise persona summary.","body":"Standing instructions for sessions bound to this persona.","effort":"high"}'
PLURNK_PERSONAS_ENABLED=1
PLURNK_PERSONAS_example_file_ENABLED=0
```

## Reading, applying, and editing

- Read at `persona://<name>/PERSONA.md` (or `persona://<name>.md`) via `read`.
- Bind to a delegated child session via `work` or `fork` (`{"target": "session://exampleChild", "persona": "example-persona", "text": "Summarize changes in example.ts."}`), or copy `persona://<name>/PERSONA.md` into `session://<session>/AGENTS.md` when customizing per-session instructions.
- Create or replace a workspace persona via `edit` on `persona://<name>/PERSONA.md` (Markdown with frontmatter or JSON definition), and remove or disable via `kill`.

## Adding and managing

| `personas` arguments | Effect |
| --- | --- |
| `{}` | List personas with origin, selectors, `scopes`, `visibility`, and status. |
| `{"alias": "example-persona"}` | Inspect one persona definition (read-only; `404` when absent). |
| `{"discover": true}` | List candidate personas from active configuration roots (`{"discover": "example"}` filters; `{"discover": {"source": "/srv/personas/example-persona.md"}}` inspects a file or directory). |
| `{"alias": "example-persona", "description": "Concise persona summary.", "body": "Standing instructions.", "effort": "high", "scopes": ["files:read"], "visibility": "actor"}` | Bind and enable an inline workspace persona (or `{"alias": "example-persona", "source": "/srv/personas/example-persona.md"}` from a path). |
| `{"alias": "example-persona", "enabled": false}` | Disable (`false`) or re-enable (`true`) a persona. |
| `{"alias": "example-persona", "remove": true}` | Remove a workspace override and restore any inherited definition. |
