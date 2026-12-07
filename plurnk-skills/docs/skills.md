# skills

An Agent Skill is a directory holding `SKILL.md` (`name` and `description` frontmatter, then instructions) and optional sibling references, scripts, and assets. Enabled skills appear at turn 0 as `skill://<name>/SKILL.md`; `read` loads skill files on demand.

## Where skills come from

| Source | Root | Precedence |
| --- | --- | --- |
| `project` | `<project root>/.agents/skills/<name>/` | 1 (highest) |
| `plurnk` | `$XDG_CONFIG_HOME/plurnk/skills/<name>/` | 2 |
| `xdg-global` | `$XDG_CONFIG_HOME/agents/skills/<name>/` | 3 |
| `global` | `~/.agents/skills/<name>/` | 4 |
| `system` | `$XDG_CONFIG_DIRS/{plurnk,agents}/skills/<name>/` | 5 |
| `service` | Built-in service tree (`skill://plurnk/`) | 6 |

Environment definitions (`PLURNK_SKILLS_<alias>`) override filesystem roots, and the `skills` tool creates a workspace override above that:

```sh
PLURNK_SKILLS_example_skill='{"source":"/srv/skills/example-skill"}'
PLURNK_SKILLS_ENABLED=1
PLURNK_SKILLS_example_skill_ENABLED=0
```

## Reading and authoring a skill

- Read instructions at `skill://<name>/SKILL.md` via `read` and list companion files via `find` (`{"path": "skill://example-skill/**"}`).
- Run skill scripts with their runtime tool (`js`, `python3`, `sh`), for example `{"script": "skill://example-skill/scripts/program.js", "args": ["--dry-run"]}`. `skill://` is read-only.
- Author or edit project skills at `.agents/skills/<name>/SKILL.md` via `edit` (or user-wide Plurnk skills across workspaces at `$XDG_CONFIG_HOME/plurnk/skills/<name>/SKILL.md`); standard roots are rescanned before every turn and hot-loaded into `skill://<name>/`.

## Adding

| `skills` arguments | Effect |
| --- | --- |
| `{}` (or `{"query": "review", "state": "disabled"}`) | List configured and root-discovered skills with status, provenance, and any Problem, optionally filtered and paginated. |
| `{"alias": "example-skill"}` | Inspect one skill definition (read-only; `404` when absent). |
| `{"discover": "https://example.com/acme/skills.git"}` | Inspect an external source (git `https`/`ssh` URL, `<server>:///skills`, folder, `SKILL.md`, or `.zip`/`.tar` archive) and return addable candidates without installing. |
| `{"alias": "example-skill", "source": "https://example.com/acme/skills.git", "ref": "main"}` | Bind and enable skill `alias` from `source` (optional git branch/tag `ref`). |
| `{"alias": "example-skill", "enabled": false}` | Disable (`false`) or re-enable (`true`) an existing skill in place without overriding its source. |
| `{"alias": "example-skill", "remove": true}` | Remove a workspace override and restore any inherited definition. |

- Local folders and `SKILL.md` paths stay live references; git, MCP, and archive sources materialize into workspace storage pinned to their commit or manifest digest.
