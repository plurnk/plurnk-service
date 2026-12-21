# Plurnk schedule specification

## §schedule-family 1. Schedule Family, RFC 8984 Task Obligations, and Daemon Module

Scheduled timers, reusable manual scripts, event-triggered automations, and RFC 8984 `Task` obligations are one workspace Functionality family named `schedule`, owned by `@plurnk/plurnk-schedule` ({§functionality-adapter}) and composed statically as a daemon module by `@plurnk/plurnk-service` ({§module-lifecycle}).

- **Module lifecycle**: Its factory reads package configuration ({§module-contract}); `setup` registers the workspace-scoped family adapter (`scopes: ["workspace"]`), binds `workspace_module_entries` (`module = "@plurnk/plurnk-schedule"`, `kind = "occurrence"`) and `workspace.schedule.{run,status}`, and `start` arms persisted rules, reconciles MCP event watches, and subscribes to `workspace/created`, `workspace/archived`, `functionality/changed`, `workspace/file-changed`, `workspace/entry-changed`, `schedule/changed`, `loop/terminated`, `stream/concluded`, and runtime-stream `stream/event` ({§schedule-triggers}, {§schedule-residency}). It claims no HTTP mounts.
- **Definition modes & RFC 8984 extensions**: Every definition shares core fields `{ rule?, title?, description?, owner?, assignee?, sticky?, catchup?, on? }` and admits RFC 8984 §3.3 vendor or URI extension properties matching `^(?:https?://\S+|urn:[A-Za-z0-9][A-Za-z0-9._:-]*|[a-z0-9]+(?:-[a-z0-9]+)*:[A-Za-z0-9_./-]+)$` while rejecting bare unnamespaced unknown properties (`400 definition-invalid`). Execution payloads form three disjoint modes:

| Mode | Required & optional execution fields | Runtime behavior |
| --- | --- | --- |
| Agentic (`prompt`, `detail.kind = "prompt"`) | `target: "session://<name>"`, `prompt: string`, optional `persona`, `outputSchema` | Validates optional JSON Schema 2020-12 `outputSchema` at admission; auto-creates `session://<name>` (with optional `persona`) when absent and delivers `prompt` via `ApplicationPort.runLoop`. |
| Deterministic (`run`, `detail.kind = "run"`) | `run: ScheduledToolCall[]` (`minItems: 1`), optional `target` | Lowers `{ server, tool, arguments?, aside? }` calls via `lowerClientCalls` at admission (refusing turn-only verbs `done`, `fail`, `wait`, `plurnk.question`, and `kill log:///...` with `400 run-invalid`) and dispatches sequentially in `_plurnk` at `0` model tokens. |
| Declarative (`detail.kind = "task"`) | Neither `prompt` nor `run`; optional `persona` when `owner` is `session://<name>` | Settles occurrence transitions and calendar rollovers in SQLite and `schedule/changed` at `0` model tokens unless `owner` is `session://<name>` on `"review"` ({§schedule-principals}) or `on` declares an explicit hook ({§schedule-triggers}). |

- **Coordinator verbs & projection**: `list`, `discover`, `add`, `replace`, `enable`, `disable`, `remove`, `workspace.schedule.run` (`{ alias }`), and `workspace.schedule.status` (`{ alias, status }`). The runtime document's authored body is `docs/schedule.md` ({§functionality-model-projection}).

## §schedule-rule 2. Rule Text, Calendar Dates, Zone, and Clock

| Aspect | Contract |
| --- | --- |
| Temporal & untimed forms (`rule`) | `"manual"` (canonical default when `rule` is omitted; arms no timer, stays `open` after execution, callable repeatedly), `"once"` (unscheduled single-shot obligation arming no timer; transitions `open → done` on completion and refuses repeat triggers with `409 already-done` until reopened or changed to `"manual"`), ergonomic one-shot duration (`+<n><s\|m\|h\|d\|w>` or ISO-8601 `P…` / `PT…`), one-shot ISO-8601 / RFC 9557 timestamp (`YYYY-MM-DDTHH:MM[:SS][Z\|±HH:MM][Zone]`, normalized to single-occurrence `DTSTART;TZID=<zone>:<local>\nRRULE:FREQ=SECONDLY;COUNT=1` with `allDay: false`), single-day ISO calendar date (`YYYY-MM-DD[Zone]`, normalized to single-occurrence `DTSTART;VALUE=DATE:YYYYMMDD\nRRULE:FREQ=DAILY;COUNT=1` in `UTC` or `DTSTART;TZID=<zone>;VALUE=DATE:YYYYMMDD\nRRULE:FREQ=DAILY;COUNT=1` otherwise, with `allDay: true`), 5-field cron (`<min> <hour> <dom> <month> <dow>`, normalized to `RRULE` with `BYSECOND=0`), or RFC 5545 text (optional `DTSTART` — wall-clock or `VALUE=DATE:YYYYMMDD` with optional `TZID` — one `RRULE` line, and optional `EXDATE`/`RDATE` lines including `VALUE=DATE:YYYYMMDD[,…]`). Validates calendar dates strictly (`overflow: "reject"`) and refuses unknown RRULE parts, duplicate `RRULE`/`DTSTART`, malformed lines, or sub-daily `VALUE=DATE` recurrences (`SECONDLY`, `MINUTELY`, `HOURLY`, `BYHOUR`, `BYMINUTE`, `BYSECOND`) with `rule-invalid`. |
| Calendar & rule subpath (`@plurnk/plurnk-schedule/rules`) | Daemon-free subpath export depending only on runtime `Temporal` and `rrule-temporal` (and re-exported from root `@plurnk/plurnk-schedule`): `ParsedRule` (`{ text, zone, allDay, rule }`), `normalizeRule`, `parseRule(text, defaultZone = "UTC")`, `nextOccurrence`, `upcoming`, `latestOnOrBefore` (`epochMilliseconds <= atMs`), `previousBefore` (`epochMilliseconds < beforeMs`), `formatCalendarDate` (canonical `"YYYY-MM-DD"` in target zone), `occursOnDate` (calendar-day membership in `zone ?? parsed.zone`), and `occurrenceKey` (`"YYYY-MM-DD"` in `parsed.zone` when `allDay` is `true`, `isoString` in `parsed.zone` when `allDay` is `false`). |
| Zone (`TZ`) | Defaults to `TZ=UTC` in `.env.defaults`, overridden by operator env, workspace `env` family ({§execution-output-identity}), and session `env` overrides ({§functionality-coordinator}). Unknown zones refuse with `zone-unknown`. |
| Clock & preview (`discover`) | No packet carries a clock. `discover` with `{}` tells the current time in the effective zone (RFC 9557, to the second); with `rule` ({§functionality-replacement}) it persists nothing and returns one inert candidate previewing the next `PLURNK_SCHEDULE_PREVIEW_OCCURRENCES` occurrences and canonical rule text. |

## §schedule-ledger 3. Occurrence Ledger, Temporal Continuity, Sticky Windows, and Streaks

```mermaid
stateDiagram-v2
    [*] --> open: admit / next window
    open --> review: assignee or owner submits
    review --> open: returned or reopened
    open --> done: owner approves or one-shot settles 200
    review --> done: owner approves
    open --> fail: owner fails or delivery >= 400
    review --> fail: owner fails
    done --> open: reopen or next recurring window
    fail --> open: reopen, enable, or repaired target
```

- **Keyed persistence & migration**: Per-alias occurrence records persist in `workspace_module_entries` (`module = "@plurnk/plurnk-schedule"`, `kind = "occurrence"`, `key = alias`), migrating legacy `@plurnk/plurnk-schedule/ledger` blobs forward on first load while falling back to `readWorkspaceModuleState` / `writeWorkspaceModuleState` when entry seams are absent.
- **Temporal continuity (`(canonicalRule, sticky)`)**: Ledger continuity hashes `(canonicalRule, Boolean(definition.sticky))`. Editing `title`, `description`, `owner`, `assignee`, `on`, `prompt`, `run`, or vendor `<domain>:<name>` / URI extension fields preserves `status`, `occurrence`, `reviewAt`, `doneAt`, `lastDoneAt`, `lastFiredAt`, and `streak`. Changing `canonicalRule` or `sticky` resets the ledger entry for the new cadence; replacing the execution payload of a delivery-failed (`status === "fail"`) rule clears its delivery `problem` and re-arms.
- **Window rollover, `sticky`, and `streak`**:
  - Current window identity is `occurrenceKey(parsed, latestOnOrBefore(parsed, nowMs))` (`"YYYY-MM-DD"` for `allDay` rules, RFC 9557 instant for wall-clock rules, `null` prior to `DTSTART`, and `"once"` / `"manual"` for untimed rules).
  - Crossing into a new recurring window `currentKey !== entry.occurrence` advances a `"done"` entry (when the new window starts after `doneAt`) to `{ status: "open", occurrence: currentKey, reviewAt: null, doneAt: null }` while preserving `streak` and `lastDoneAt`.
  - Crossing a recurring window while `"open"` or `"review"` carries the overdue `occurrence` and `status` forward unchanged when `sticky === true`, and advances to `{ status: "open", occurrence: currentKey, reviewAt: null, doneAt: null, streak: 0 }` when `sticky !== true`.
  - Transitioning into `"done"` increments `streak` at most once per distinct `occurrence` key (`settledOccurrence`); transitioning into `"fail"` resets `streak` to `0`.
  - `detail` and `ACTION_OUTPUT` project `status`, `occurrence`, `streak`, `sticky`, `reviewAt`, `doneAt`, `lastFiredAt`, and optional `title`, `description`, `owner`, `assignee`.

## §schedule-principals 4. Principal Authorization and Bilateral Review Lifecycle

| Principal (`identity.isAdmin`) | Visibility (`canViewDefinition`) | Definition mutations (`add`, `replace`, `enable`, `disable`, `remove`) | Execution & status (`workspace.schedule.run`, `workspace.schedule.status`) |
| --- | --- | --- | --- |
| Admin / operator / unattenuated model (`isAdmin !== false`) | All workspace definitions | Full agentic, scripted, trigger, and declarative definitions | Full `run` and `status` (`open \| review \| done \| fail`) |
| Participant or attenuated-session owner (`isAdmin === false`, `owner === callerUri` for `acp://<actor.id>` or `session://<sessionName>`) | `owner === callerUri \|\| assignee === callerUri` | Declarative obligations only (`403 schedule-execution-forbidden` on `prompt`, `run`, or `on`); `admit` stamps `owner: callerUri` when omitted (`403 schedule-owner-forbidden` on foreign `owner`) | `run` refused (`403 schedule-execution-forbidden`); `status` permits `open \| review \| done \| fail` |
| Participant or attenuated-session assignee (`isAdmin === false`, `assignee === callerUri !== owner`) | `owner === callerUri \|\| assignee === callerUri` | Cannot `replace`, `enable`, `disable`, or `remove` owner's obligation (`403 schedule-owner-forbidden`) | `run` refused (`403 schedule-execution-forbidden`); `status` permits `open \| review` only (`403 schedule-transition-forbidden` on `done` or `fail`) |
| Unauthenticated or unrelated non-admin | Hidden (`false`) | `403 schedule-forbidden` when `callerUri` absent; `403 schedule-owner-forbidden` on foreign alias | `403 schedule-forbidden` when `callerUri` absent; `404 not-found` on invisible alias |

- **Silence-by-default vs `session://<owner>` review wakeup**: Human-owned obligations (`owner` omitted or `acp://<id>`) without explicit `on.<status>` hooks settle status transitions purely in SQLite and `schedule/changed` at `0` model tokens. When an obligation with `owner: "session://<name>"` enters `"review"` (and no custom `on.review` overrides it), the scheduler wakes `session://<name>` (auto-creating it with optional `persona` when absent) via `ApplicationPort.runLoop` with causal `actor` and `source` (`acp://<actor.id>` or `schedule:///rules/<alias>#review`) and a factual review prompt so the owning session can inspect evidence and settle `status: "done"` or `status: "open"` without `loop/terminated` overwriting its verdict.
- **Explicit transition hooks**: `on: { review?, done?, fail?, due? }` runs `{ target, prompt, persona? }` via `runLoop` or `{ run }` via `dispatchClientAction` when the named state or due boundary is entered.

## §schedule-triggers 5. Durable URI Event Triggers and Watch Notifications

- **`schedule/changed` Watch notifications**: `ApplicationPort.emitNotification` broadcasts `schedule/changed` (`{ workspaceId, alias, event: "created" | "updated" | "triggered" | "status" | "removed", status, owner?, assignee?, occurrence?, streak?, actor? }`) on sync additions, updates, removals, executions, window rollovers, and status transitions.
- **URI event trigger forms (`on` string, string array, or `on.events`)**:
  1. `<server>:///events/<topic>[?k=v&...]`: Reconciles `workspace.mcp.events.watch` (`{ server, event, query?, unwatch? }`) during workspace sync and re-arms on `functionality/changed` for `family === "mcp"`. Reads appended NDJSON lines on `subscribeToRuntimeStream` `stream/event` matching `<server>:///events/<encodeURIComponent(event)>` and filters every query pair `(k, v)` against `String(payload[k] ?? payload.data?.[k]) === v`.
  2. `workspace:///<glob>`: Matches `workspace/entry-changed` `target` paths via POSIX glob matching.
  3. `schedule:///rules/<aliasGlob>#<state>`: Matches `schedule/changed` (`event === "status"`, `status === state`, `alias !== selfAlias`) while tracking causal chains to suppress cyclic re-triggering (`A → B → A`).
  4. Relative file path globs (no `://`, e.g. `src/**/*.ts`): Matches `workspace/file-changed` paths.
- **Cooldown coalescing & concurrency rail**: Event triggers respect `PLURNK_SCHEDULE_MIN_INTERVAL_SEC` per alias, coalescing bursts within `< minIntervalMs` of `lastFiredAt` (or while in flight) into at most one trailing timer at `lastFiredAt + minIntervalMs` and skipping concurrent execution when already delivering. Triggered `prompt` deliveries append concise `Trigger:` and `Event:` lines.

## §schedule-delivery 6. Delivery, Catchup, On-Demand Execution, and Step Receipts

- **Execution modes & receipts**: Agentic (`prompt`) schedules resolve `session://<name>` (auto-creating when absent; refusing archived sessions with `409 target-archived`) and deliver via `ApplicationPort.runLoop` with source `schedule://<alias>` (forwarding optional `outputSchema`), settling obligation status on `loop/terminated`. Scripted (`run`) schedules dispatch lowered `PlurnkStatement[]` sequentially in `_plurnk` via `ApplicationPort.dispatchClientAction` with actor `schedule://<alias>`, awaiting any `102` execution stream conclusion (`stream/concluded`), stopping at the first step `>= 400`, and returning compact per-step `results` (`{ index, server, tool, status, uri?, preview?, problem? }`) on `workspace.schedule.run`.
- **Cursor, first arming & `catchup`**: `add`/`replace` records the admission instant as the first arming cursor for new cadences. `catchup` defaults to `true` for one-shot (`COUNT=1`) and daily-or-slower (`DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY`) rules and `false` for sub-daily rules: when `true` on executable schedules, arming after sleep or restart queries `nextOccurrence` from `lastFiredAt ?? createdAt` so missed windows fire once immediately without replaying a backlog. Pure declarative obligations roll their occurrence window directly to `now` at `0` model tokens.
- **On-demand triggering, inspection & `status`**: `workspace.schedule.run` (`plurnk.schedule({ alias, trigger: true })`, with RENO tolerance for boolean `run: true`/`fire: true`/`execute: true`/`invoke: true`) executes `<alias>` immediately as a `host` effect (refusing completed `"once"` obligations with `409 already-done`), bare `{ alias }` inspects read-only with `{ family: "schedule", alias, executed: false, definition }`, and `workspace.schedule.status` (`plurnk.schedule({ alias, status })`) transitions obligation state (`open`, `review`, `done`, `fail`).
- **Concurrency & re-entrancy**: Each `(workspace, alias)` permits at most one active delivery at a time. Concurrent or re-entrant `workspace.schedule.run` calls (including direct or mutual schedule recursion) refuse with `409 already-running`; an armed timer firing while the same `(workspace, alias)` is already delivering skips overlapping execution and re-arms the next occurrence.

## §schedule-residency 7. Residency, Environment, and Problems

- **Residency & quiescence**: Cooling a workspace leaves its timers armed; archiving a workspace disarms its timers and MCP event watches while preserving its ledger until unarchived; `disable` and `remove` disarm through the published rule set (`remove` deletes the occurrence entry). At daemon start the module syncs every unarchived workspace's enabled definitions. `quiescence()` ({§module-contract}) reports `"schedule:delivering"` while any occurrence, scripted step wait, or tracked loop is in flight, and reports `nextWakeAt` as the earliest armed timer or coalesced trigger timestamp (`null` when none is armed).
- **Environment & operator confinement**: `PLURNK_SCHEDULE_<alias>` holds one complete JSON definition ({§env-knob}); `PLURNK_SCHEDULE_ENABLED=1` arms host-origin rules by default, and `<alias>_ENABLED=0` retains a rule without arming it. Three host-only confinement knobs ({§operator-config-precedence}) bound non-`host` workspace schedules and advertise `{ minIntervalSeconds, maxPerWorkspace, maxTotal }` via `policy()` on `ApplicationDaemonPolicy.schedule`: `PLURNK_SCHEDULE_MIN_INTERVAL_SEC` (default `0` = unrestricted; refuses non-`host` recurring rules with minimum spacing `< PLURNK_SCHEDULE_MIN_INTERVAL_SEC` with `403 interval-forbidden`, leaving `host`-origin rules, untimed `"manual"` / `"once"` obligations, and one-shot timers exempt, and paces URI event triggers per alias) and `PLURNK_SCHEDULE_MAX_PER_WORKSPACE` / `PLURNK_SCHEDULE_MAX_TOTAL` (default `0` = unlimited; bounds enabled timed `open` non-`host` schedules per workspace and across all unarchived workspaces, refusing above the cap with `409 schedule-limit-exceeded` without surfacing raw global operator ceilings when `MAX_TOTAL` trips).

| Problem code | Status | Contract |
| --- | --- | --- |
| `alias-required` | 400 | schedule definition needs an alias. |
| `definition-invalid` | 400 | The schedule definition is invalid. |
| `run-invalid` | 400 | A scheduled tool call could not be lowered or uses a turn-only verb. |
| `rule-invalid` | 400 | The rule of '*alias*' is unreadable: *cause*. |
| `zone-unknown` | 400 | Unknown time zone. |
| `authority-invalid` | 400 | Schedule resources use an empty authority. |
| `interval-forbidden` | 403 | Non-`host` recurring rule spacing is below `PLURNK_SCHEDULE_MIN_INTERVAL_SEC`. |
| `schedule-forbidden` | 403 | Non-admin participant request lacks an authenticated exterior actor identity. |
| `schedule-execution-forbidden` | 403 | Non-admin participant attempted to author `prompt`, `run`, or `on` payloads or call `workspace.schedule.run`. |
| `schedule-owner-forbidden` | 403 | Non-admin participant attempted to author, replace, enable, disable, or remove an obligation not owned by their `acp://<id>`. |
| `schedule-transition-forbidden` | 403 | Non-owner assignee attempted a terminal `done` or `fail` status transition. |
| `not-found` | 404 | The schedule resource does not exist (or is invisible to the calling participant). |
| `target-missing` | 404 | No session named '*name*' exists in this workspace (when session creation is unavailable). |
| `already-done` | 409 | Completed `"once"` obligation cannot be triggered again until reopened or switched to `"manual"`. |
| `already-running` | 409 | Schedule '*alias*' is already running in this workspace (guards re-entrant and overlapping triggers). |
| `schedule-limit-exceeded` | 409 | Active timed non-`host` schedule count reached `PLURNK_SCHEDULE_MAX_PER_WORKSPACE` or `PLURNK_SCHEDULE_MAX_TOTAL`. |
| `target-archived` | 409 | Session '*name*' is archived. |
| `delivery-failed` | 502 | Delivering the scheduled item '*alias*' failed. |
| `configuration-invalid` | 503 | Schedule confinement policy configuration is malformed. |
