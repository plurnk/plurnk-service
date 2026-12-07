# `session://` — sessions, delegation, and messages

## Summary

Coordinate sessions (`work`, `fork`, `send`, `wait`, `kill`, `done`, `fail`), request isolated `bare` inference, and manage session/workspace entries.

| Address | Meaning | Model access |
| --- | --- | --- |
| `session://exampleSessionName` | Named session (authority-only: no path, query, or fragment) | `work`/`fork` create; `send` messages; `read` collects; `kill` terminates. |
| `message://exampleSessionName/00` | Retained message | `read`/`find`/`copy` inspect; `send`/`done`/`fail` reply. Source is immutable. |
| `ops://exampleSessionName/1` | Loop conclusion (`<session>/<loop>`; `<session>/<loop>/<turn>` reads one turn's operations) | `read`/`find`/`copy` inspect; source is immutable. |
| `session://exampleSessionName/example.md` | Model's internal session Extended Storage | Read, edit, or kill across sessions (`kill` deletes that entry; `kill` on `session://<name>` cancels the session). Private to the model; deliver to users via plain relative project paths or `attachments`. |
| `session://exampleSessionName/AGENTS.md` | Session instruction sheet | Read automatically by `exampleSessionName` when created or updated. |
| `persona://examplePersona/PERSONA.md` | Discovered persona role | `read`/`find` inspect; bind via `persona` on `work`/`fork` (or `copy` to `session://<name>/AGENTS.md`). |
| `workspace:///example.md` | Model's internal cross-session Extended Storage | Read, edit, or kill from any session in the workspace. Private to the model; deliver to users via plain relative project paths or `attachments`. |

- **Channels & projections**: entries with a readable projection (HTML, notebooks, PDFs, media) expose `#readable` (`text/markdown`) alongside the default source channel (`body`); `#readable` updates automatically on source writes.
- **Media retention**: an unscoped `read` of an image, PDF, or audio resource attaches the native media (captioned with its `log:///` coordinate) on supporting model routes until you `kill` that `read` log row; a line-scoped `read` (such as `range: "1,-1"` or `#readable`) projects concise text metadata without attaching raw media bytes.

## Delegation

`work` starts a fresh log with the task prompt; `fork` branches a settled log into a new child session (`target: "session://<name>"`, optional `from: "session://<donor>"` defaulting to the calling session), copying the donor's log and `session://<donor>/*` scratch entries into `session://<child>/*` while supervising `<child>` under the caller. `send` to an existing session (`session://<name>`) delivers a follow-up task. Session names match `[A-Za-z0-9][A-Za-z0-9_-]{0,62}` (case-sensitive, authority-only `session://<name>` with no path or query; omit `target` on `work`/`fork` to auto-mint a name).

- **Role & route options (`persona`, `model`, `effort`, `AGENTS.md`)**: pass `persona` (`"examplePersona"`), `model`, and/or `effort` on `work`/`fork` when creating a child session, and/or write custom instructions to `session://exampleChild/AGENTS.md` so the child's next turn reads them automatically.
- **Parent visibility**: parents observe a direct child's mutations, messages, executor calls, and spawns in their own log without waking; child exploration and curation (`note`, `read`, `find`, `bare`, `wait`, log `kill`) stay local to the child.

## Lifecycle

| Tool & arguments | Behavior |
| --- | --- |
| `wait` `{}` (or `{"seconds": 60}`) | Park at the end of the turn while live work (an open session or stream) is active, waking when work settles, a message arrives, or `seconds` expires (expiry resumes inspection without cancelling work; emit follow-up `read`/`send` calls on the waking turn). |
| `_plurnk` `read` of `ops://exampleChild/1` | Delivered once when a child loop concludes, waking a waiting parent with the child's terminal reply or Problem (`read` with `range` inspects further slices). |
| `read` `{"path": "session://exampleChild"}` | Collect the child's latest loop outcome (`425` while the child is still running). |
| `kill` `{"path": "session://exampleChild"}` | Cancel the child session and its descendants (history remains readable; a later `send` starts a new loop). |

`note` and `kill` curation can accompany `done` or `fail` in the concluding turn.

## Messages

`## Open Work` lists unresolved `messages` (`message://<session>/<id>`). Iff there is only one Open Message, `target` is optional:

| Tool & arguments | Effect on Open Message |
| --- | --- |
| `done` `{ target?, text, attachments? }` | Complete and resolve the Open Message (`text: ""` resolves silently when no spoken reply is needed). |
| `fail` `{ target?, text, attachments? }` | Fail and resolve the Open Message without cancelling the session. |
| `send` `{ target?, text, attachments?, reply?, wake? }` | Send a progress update while leaving the Open Message unresolved, or send a message to another session when `target` is `session://<peer>` (`reply: false` delivers passively without an Open Message; `reply: false, wake: true` wakes without requiring a reply). |

`attachments` (`["report.pdf", "workspace:///example.md"]`) are materialized for the recipient as `message://<recipient>/<id>/<index>-<basename>`.

## Bare inference

`bare` (`{"text": "A self-contained prompt, with everything it needs pasted in."}`) runs one stateless, toolless model call with no log, files, or tools—only `text`. Consecutive `bare` calls run concurrently and return their answers as ordinary `bare` receipts in the next packet.

## Turn sources

| Address | Read-only source in the named session's history |
| --- | --- |
| `ops://<session>/<loop>/<turn>` | Exact submitted turn operations. |
| `reasoning://<session>/<loop>/<turn>` | Provider reasoning (when exposed) or harness turn rationale. |
| `note://<session>/<loop>/<turn>/<item>` | Literal `note` body (searchable via `find` and readable after log curation or `fork`). |

`kill` on a `log:///` `read` row retires only the log projection; `ops://`, `reasoning://`, and `note://` remain readable.
