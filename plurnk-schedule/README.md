# @plurnk/plurnk-schedule

Workspace `schedule` Functionality module for timed schedules, reusable `"manual"` scripts, and single-shot `"once"` obligations. Items execute either an agentic session turn (`prompt`) or deterministic `_plurnk` tool steps (`run`) without model inference.

```dotenv
TZ=America/New_York
PLURNK_SCHEDULE_heartbeat={"rule":"0 * * * *","target":"session://plurnkbot","prompt":"Check pending messages."}
```

| Surface | Contract |
| --- | --- |
| Definitions | Agentic `{ rule?, target, prompt, persona?, catchup? }` delivers `prompt` from `schedule://<alias>` to `session://<name>` (creating the session if absent; `409 target-archived` if archived). Scripted `{ rule?, run, target?, catchup? }` lowers `{ server, tool, arguments?, aside? }[]` at admission and runs steps sequentially in `_plurnk`, stopping at the first status `>= 400`. |
| `rule` forms | `"manual"` (default when omitted; untimed, stays `open`), `"once"` (untimed single-shot; `open → done` on `200`), relative duration (`+<n><s\|m\|h\|d\|w>` or ISO `P…`/`PT…`), ISO-8601 / RFC 9557 timestamp, 5-field cron, or RFC 5545 `RRULE` (`DTSTART`, `EXDATE`, `RDATE`). |
| Verbs & actions | `list`, `discover` (`{}` returns current time in `TZ`; `{ rule }` previews `PLURNK_SCHEDULE_PREVIEW_OCCURRENCES` occurrences), `add`, `replace`, `enable`, `disable`, `remove`, `workspace.schedule.run` (`{ alias, trigger: true }`), and `workspace.schedule.status` (`open \| done \| fail`). |
| `catchup` & concurrency | `catchup` defaults to `true` for one-shot (`COUNT=1`) and daily-or-slower rules, `false` for sub-daily rules — firing missed windows once without replaying a backlog. At most one delivery per `(workspace, alias)` runs at a time (`409 already-running`). |
| Environment | `TZ` (default `UTC`), `PLURNK_SCHEDULE_<alias>` (host-origin JSON definition; `_` maps to `-`), `PLURNK_SCHEDULE_ENABLED` / `<alias>_ENABLED`, `PLURNK_SCHEDULE_PREVIEW_OCCURRENCES`, and non-host confinement ceilings `PLURNK_SCHEDULE_MIN_INTERVAL_SEC`, `PLURNK_SCHEDULE_MAX_PER_WORKSPACE`, `PLURNK_SCHEDULE_MAX_TOTAL` (`0` = unrestricted). |

See [`SPEC.md`](SPEC.md) and [`.env.defaults`](.env.defaults).
