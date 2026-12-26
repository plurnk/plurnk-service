# schedule

Schedules manage recurring rules, calendar-date obligations, one-shot timers, reusable manual scripts (`rule: "manual"`, the default when omitted), single-shot obligations (`rule: "once"`), and URI event triggers (`on`) with lifecycle `open`, `review`, `done`, or `fail`. Items are addressable at `schedule:///rules/<alias>` (`find`, `read`, `edit`, `kill`) and run an agentic turn on `target` (`session://<name>`, optional `persona`) with `prompt`, execute an ordered `_plurnk` tool-call array (`run`) at zero model tokens, or track declarative obligations (`title`, `description`, `owner`, `assignee`, `sticky`, and `<domain>:<name>` or URI extension properties).

| `schedule` arguments | Effect |
| --- | --- |
| `{}` | List obligations and schedules (`status`, `kind`, `occurrence`, `rule`, `next`, `exhausted`, `lastFiredAt`, `reviewAt`, `doneAt`, `lastDoneAt`, `loopId`); filter with `{"status": "open", "exhausted": false}`. |
| `{"alias": "sync"}` | Inspect one item read-only (`executed: false`; `404` when absent; also readable at `schedule:///rules/sync`). |
| `{"discover": true}` | Return the current time in the effective `TZ` without persisting anything. |
| `{"discover": "+15m"}` | Return current time and preview `PLURNK_SCHEDULE_PREVIEW_OCCURRENCES` occurrences of a rule. |
| `{"alias": "daily", "rule": "0 9 * * *", "target": "session://exampleSession", "prompt": "Check release status."}` | Arm an agentic schedule (auto-creates `session://exampleSession` if absent; optional `"persona"`, `"outputSchema"`). |
| `{"alias": "sync", "run": [{"server": "plurnk", "tool": "sh", "arguments": {"text": "git fetch --quiet"}}]}` | Save a reusable `"manual"` scripted `_plurnk` action. |
| `{"alias": "habit", "rule": "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY", "title": "Daily check", "owner": "session://exampleSession", "assignee": "acp://alice", "sticky": true}` | Track a calendar-date obligation; transitioning to `"review"` wakes `owner` when `owner` is `session://<name>`. |
| `{"alias": "on-push", "on": "github:///events/push?branch=main", "target": "session://exampleSession", "prompt": "Verify main build."}` | Trigger on matching MCP events, `workspace:///<glob>`, `schedule:///rules/<glob>#<state>`, or relative file globs (`src/**/*.ts`). |
| `{"alias": "sync", "trigger": true}` | Execute `<alias>` immediately on demand and return compact per-step `results` for scripted runs. |
| `{"alias": "habit", "status": "review"}` | Transition status (`open`, `review`, `done`, `fail`); `"review"` and `"done"` require an active occurrence (`409` before `DTSTART` or on inactive calendar dates). |
| `{"alias": "daily", "enabled": false}` | Disarm (`false`) or re-arm/retry (`true`) an item. |
| `{"alias": "daily", "remove": true}` | Remove a workspace schedule or completed obligation (or `kill` `schedule:///rules/daily`). |

- `rule`: `"manual"` (default when omitted; reusable, stays `open`), `"once"` (single-shot; settles `done` and refuses repeat triggers with `409` until reopened), `+30s` / `+15m` / `+2h` / `+1d` / `PT15M`, ISO-8601 timestamp (`2026-11-18T09:00:00Z`), ISO calendar date (`2026-12-21`), 5-field cron (`min hour dom month dow`), or RFC 5545 `DTSTART`/`RRULE` (including `DTSTART;VALUE=DATE:YYYYMMDD`).
- Editing `title`, `description`, `owner`, `assignee`, `on`, `prompt`, `run`, or `<domain>:<name>` extension properties preserves active `status`, `occurrence`, and `lastDoneAt`; changing `rule` or `sticky` resets occurrence continuity.
- Recurring obligations advance `"done"` occurrences to `"open"` at the next window; unsettled `"open"` or `"review"` windows carry forward when `sticky: true`, and advance or expire at midnight (`occurrence: null` until the next scheduled date) when `sticky: false`. Setting `"ephemeral": true` (forbidden with `"manual"`) auto-removes a non-host one-shot or finite schedule once settled `"done"` and exhausted (retaining completed `VALUE=DATE` items until midnight; `"fail"` items stay for inspection).
- `on` accepts a trigger string, a non-empty array of trigger strings, or `{ "events"?, "review"?, "done"?, "fail"?, "due"? }` where each transition hook is `{"target": "session://exampleSession", "prompt": "Inspect update."}` or `{"run": [{"server": "plurnk", "tool": "note", "arguments": {"text": "settled"}}]}`; event triggers coalesce bursts under `PLURNK_SCHEDULE_MIN_INTERVAL_SEC`.
- Turn-only verbs (`done`, `fail`, `wait`, `plurnk.question`, and `kill` on `log:///...`) are refused in `run` arrays at admission (`400 run-invalid`).
