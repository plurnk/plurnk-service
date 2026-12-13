# @plurnk/plurnk-skills

Daemon module (`@plurnk/plurnk-skills/module`) for standard [Agent Skills](https://agentskills.io): multi-root discovery, `service.skills.*` and `workspace.skills.*` (`plurnk.skills`) management, live local folders, pinned Git/archive materializations, SEP-2640 MCP skills (`<server>:///skills/<name>`), and read-only `skill://<name>/` resource trees. (`@plurnk/plurnk-agent-skills` owns the directory/manifest loader.)

| Surface | Contract |
| --- | --- |
| Actions & scopes | `{service,workspace}.skills.{list,discover,add,replace,enable,disable,remove}`, model `plurnk.skills`, and ACPv2 `skills:<alias>` toggles. |
| Sources | Standard roots (`<project>/.agents/skills`, `$XDG_CONFIG_HOME/plurnk/skills`, `$XDG_CONFIG_HOME/agents/skills`, `~/.agents/skills`), local folders or `SKILL.md` files, Git remotes (`ref` pinned to `commit`), `.zip`/`.tar*` archives, and SEP-2640 MCP server skills (`<server>:///skills/<name>`, SHA-256 manifest digest pinned via `workspace.mcp.skills`). |
| Environment & confinement | `PLURNK_SKILLS_<alias>`, `PLURNK_SKILLS_ENABLED` / `<alias>_ENABLED`, `PLURNK_SKILLS_FETCH_TIMEOUT_MS`, `PLURNK_SKILLS_WORKSPACE_SOURCES` (`mcp,git,local`), and `PLURNK_SKILLS_PUBLIC_ONLY` (`1` requires public `https://` Git remotes for non-operator sources). |

See [`SPEC.md`](SPEC.md) and [`.env.defaults`](.env.defaults).
