# env

Commands receive admitted ambient variables and cascaded runtime env files (`<project>/.agents/.env`, `$XDG_CONFIG_HOME/plurnk/env`, `$XDG_CONFIG_HOME/agents/.env`, `~/.agents/.env`, and `$XDG_CONFIG_DIRS/{plurnk/env,agents/.env}` when `PLURNK_SERVICE_ROOTS` includes `system`), then workspace defaults (`env:///NAME`), then session overrides (`env://<session>/NAME`).

| `env` arguments | Effect |
| --- | --- |
| `{}` | List effective variables, values, enabledness, and origins (`host`, `service`, `workspace`, `session`). |
| `{"alias": "NODE_ENV"}` | Inspect one variable definition (read-only; `404` when absent). |
| `{"discover": true}` | List settable variables declared by installed `.env.defaults` panels and `<project>/.env.example` (`{"discover": "PORT"}` or `{"discover": {"query": "PORT", "source": "@plurnk/plurnk-service"}}` filters by name/comment or source). |
| `{"alias": "NODE_ENV", "value": "production"}` | Set and enable a variable (verbatim string, no interpolation) for every subsequent command in this session. |
| `{"alias": "CI", "enabled": false}` | Withdraw a variable (including an inherited ambient or workspace variable) from this session's commands without deleting the entry (`"enabled": true` restores it). |
| `{"alias": "NODE_ENV", "remove": true}` | Remove this session's override and restore any inherited workspace or ambient value. |

- `env:///NAME` addresses workspace scope (`edit`/`kill` act on workspace defaults regardless of caller; returns `404` when `NAME` exists only in a session override). `env://<session>/NAME` addresses explicit overrides in `<session>` (`404` when `NAME` exists only in `env:///NAME`).
- Subprocesses (`sh`, `js`, `python3`) receive a fresh per-command `$PLURNK_ENV` scratch file unlinked on exit; `KEY=VALUE` lines appended during that run (`printf 'FOO=bar\n' >> "$PLURNK_ENV"`) are admitted into `session` scope (`workspace` scope for `_plurnk`) and listed under `"env"` on the settled `exec:///` receipt.
- `PLURNK_*` and provider credential names are reserved and refused here; see `skill://plurnk/configuration/.env.defaults` for Plurnk settings and `mcp:///plurnk/mcp.json` for binding credentials to an MCP server via `${NAME}`.
