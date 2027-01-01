# @plurnk/plurnk-schedule

Workspace `schedule` Functionality module for timed schedules, reusable `"manual"` scripts, single-shot `"once"` obligations, RFC 8984 `Task` obligations (`open → review → done | fail`), and URI event triggers (`on`). Items execute an agentic session turn (`prompt`), deterministic `_plurnk` tool steps (`run`), or zero-inference declarative tracking with bilateral `session://<owner>` review wakeups.

```dotenv
TZ=America/New_York
PLURNK_SCHEDULE_heartbeat={"rule":"0 * * * *","target":"session://plurnkbot","prompt":"Check pending messages."}
```

| Surface | Contract |
| --- | --- |
| Definitions | Agentic `{ rule?, target, prompt, persona?, outputSchema?, ... }`, scripted `{ rule?, run, target?, ... }`, or declarative `{ rule?, title?, description?, owner?, assignee?, sticky?, on?, ... }` with RFC 8984 `<domain>:<name>` and URI vendor extension fields. |
| `rule` forms | `"manual"` (default when omitted; untimed, stays `open`), `"once"` (untimed single-shot; `open → done` on `200`), relative duration (`+<n><s\|m\|h\|d\|w>` or ISO `P…`/`PT…`), ISO-8601 / RFC 9557 timestamp, ISO calendar date (`YYYY-MM-DD[Zone]`), 5-field cron, or RFC 5545 `RRULE` (`DTSTART;VALUE=DATE:YYYYMMDD`, `EXDATE`, `RDATE`). |
| Lifecycle & triggers | `open \| review \| done \| fail` with `(canonicalRule, sticky)` continuity, calendar window rollover and non-sticky day-end midnight expiry, `schedule:read` / `schedule:write` declarative task capabilities, `owner: "session://<name>"` review wakeups, `xyz.plurnk.schedule.changed` Watch notifications, and `on` triggers (`<mcp>:///events/<topic>?k=v`, `workspace:///<glob>`, `schedule:///rules/<glob>#<state>`, and project file globs). |
| Environment | `TZ` (default `UTC`), `PLURNK_SCHEDULE_<alias>` (host-origin JSON definition; `_` maps to `-`), `PLURNK_SCHEDULE_ENABLED` / `<alias>_ENABLED`, `PLURNK_SCHEDULE_PREVIEW_OCCURRENCES`, and non-host confinement ceilings `PLURNK_SCHEDULE_MIN_INTERVAL_SEC`, `PLURNK_SCHEDULE_MAX_PER_WORKSPACE`, `PLURNK_SCHEDULE_MAX_TOTAL` (`0` = unrestricted). |

See [`SPEC.md`](SPEC.md) and [`.env.defaults`](.env.defaults).
