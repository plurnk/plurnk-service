# @plurnk/plurnk-personas

Daemon module (`@plurnk/plurnk-personas/module`) for service and workspace personas: 4-tier root discovery (`<project>/.agents/personas`, `$XDG_CONFIG_HOME/plurnk/personas`, `$XDG_CONFIG_HOME/agents/personas`, `~/.agents/personas`), `service.personas.*` and `workspace.personas.*` (`plurnk.personas`) management, inline or source-backed definitions, and writable `persona://<name>/PERSONA.md` resource trees.

| Surface | Contract |
| --- | --- |
| Actions & resource tree | `{service,workspace}.personas.{list,discover,add,replace,enable,disable,remove}`, ACPv2 `persona` config option, and whole-resource `edit` / `kill` on `persona://<name>/PERSONA.md`. |
| Environment & confinement | `PLURNK_PERSONA` (default persona seeded onto new root sessions; cascades `host → service → workspace → session`), `PLURNK_PERSONAS_<alias>` (`{"source":"…"}` or `{"description":"…","body":"…"}`, optional `model`, `effort`, `outputSchema`, `scopes`, and `visibility`), and `PLURNK_PERSONAS_ENABLED` / `<alias>_ENABLED`. Non-operator local `source` paths follow `PLURNK_SERVICE_PROJECT_ROOT_BASE` confinement. |

See [`SPEC.md`](SPEC.md) and [`.env.defaults`](.env.defaults).
