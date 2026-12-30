# @plurnk/plurnk-execs

Framework and author contract for first-party `@plurnk/plurnk-execs-*` runtime packages (`package.json#plurnk.kind === "exec"`, with static `runtimes[]` or dynamic `runtimesModule`) and module-contributed runtimes (`RuntimeRegistrationSeam`).

- **Addressing:** Execution streams claim `exec:///<tag>/<id>#<channel>` (e.g., `exec:///sh/ab3d5678#stdout` or `exec:///mcp/c2d45678#results`), while runtime tool schemas publish at `mcp:///plurnk/<tag>.json` (cataloged in `mcp:///plurnk.md` and `mcp:///plurnk.json`).
- **Authoring:** Subprocess runtimes extend `SubprocessExecutor` (`spawnArgs()`, `binary`); in-process or logical runtimes extend `BaseExecutor` (`channels`, `run()`, optional `prepare()`, `probe()`, `effect()`, `toolRegistry()`).

## Exports

| Slice | Exports |
| --- | --- |
| Base classes & helpers | `BaseExecutor`, `SubprocessExecutor`, `Shell`, `SpawnAccounts`, `SpawnLauncher`, `tokenizeArgv`, `CommandSyntaxError`, `Results`, `renderJsonResult` |
| Runtime declarations & schemas | `RuntimeTag`, `RuntimeDeclaration`, `RuntimeInvocation`, `RuntimeSummary`, `ToolInputSchema`, `DocFile` |
| Discovery & module seam | `discover`, `Policy` (`Policy.isKey`, `Policy.enabledAcross`), `RuntimeRegistrationSeam`, `RuntimeRegistration`, `Executor` |
| Knob constants & error bounds | `ERROR_DETAIL_LIMIT` (`"PLURNK_EXECS_ERROR_DETAIL_LIMIT"`), `PIPE_DRAIN_MS` (`"PLURNK_EXECS_PIPE_DRAIN_MS"`), `ErrorDetail`, `SPAWN_USER` (`"PLURNK_EXECS_SPAWN_USER"`), `SPAWN_LAUNCHER` (`"PLURNK_EXECS_LAUNCHER"`) |

## Environment (`.env.defaults`)

| Variable | Effect |
| --- | --- |
| `PLURNK_EXECS_<TAG>=0` | Disables one runtime tag (subtractive across layers). |
| `PLURNK_EXECS_ONLY=<list>` | Admits only the listed comma-separated tags (empty admits none). |
| `PLURNK_EXECS_ERROR_DETAIL_LIMIT` | Maximum diagnostic characters in model-facing errors (default `512`). |
| `PLURNK_EXECS_PIPE_DRAIN_MS` | Post-exit pipe-drain grace in milliseconds before detaching orphaned `stdout`/`stderr` pipes once `-pid` exits (default `50`). |
| `PLURNK_EXECS_SPAWN_USER` | Optional host account name or `uid[:gid]` subprocess runtimes spawn as. |
| `PLURNK_EXECS_LAUNCHER` | Optional host argv prefix prepended to every subprocess runtime probe and spawn (`bwrap --die-with-parent ... --`, `sandbox-exec -f ... --`). |
| `PAGER`, `GIT_PAGER`, `NO_COLOR`, `CI` | Subprocess non-interactive floors (`cat`, `cat`, `1`, `1`) applied when unset. |

See [`SPEC.md`](SPEC.md) and [`.env.defaults`](.env.defaults).
