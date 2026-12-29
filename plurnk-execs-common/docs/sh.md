# sh

`sh` runs `text` with `-c` in the shell its summary names (`$SHELL`, or `/bin/sh` when unset).

| Arguments | Behavior |
| --- | --- |
| `{"text": "printf 'hello\\n' > hello.txt", "cwd"?: "packages/app"}` | Run `text` inline via `<shell> -c`. |
| `{"script": "deploy.sh", "args"?: ["--dry-run"], "cwd"?: "packages/app"}` | Run a local, `session://`, or `skill://` script directly in the interpreter with `args` (`string[]`); no executable bit is required. |
| `cwd` | Working directory (defaults to the workspace project root). |

## Environment

- Provider credentials and `PLURNK_*` settings are stripped before launch; admitted host variables (`(PLURNK_SERVICE_EXEC_ENV_INHERIT ∪ PLURNK_SERVICE_EXEC_ENV_INCLUDE) \ PLURNK_SERVICE_EXEC_ENV_EXCLUDE`), runtime `.env` files, and `env` (`mcp:///plurnk/env.json`) entries pass through.
- Each command receives its own `$PLURNK_ENV` scratch file path, unlinked when that command exits: appending `KEY=VALUE` lines during that run (for example `printf 'FOO=bar\n' >> "$PLURNK_ENV"`) admits them into `session` `env` (`workspace` `env` for `_plurnk`) and records `"env": ["FOO"]` on the settled stream receipt.

## Channels and settlement

Output streams under the receipt's `stream` address (for example `exec:///sh/ab3d5678`):

- `#stdout` (default) and `#stderr` (`text/stream`): while running, `## Open Work` reports each channel's size and growth; on completion, `_plurnk` emits one `read` per non-empty channel (full output when it fits the budget, or a bodiless size/range receipt with `exitCode`).
- Nonzero `exitCode` is the command's exit status, not an operation failure.
- A stream settles once every process holding `#stdout` and `#stderr` closes them; streams still running on `kill` or loop/daemon teardown receive `SIGHUP` (then `SIGKILL`) across their process group, whereas background children started with closed or redirected `stdin`, `stdout`, and `stderr` (for example `nohup exampleServer </dev/null >/tmp/example.log 2>&1 &`) settle the command immediately and outlive teardown.
- Read a slice of a running or settled stream via `read` with `{"path": "exec:///sh/ab3d5678#stdout", "range": "17,40"}`.
