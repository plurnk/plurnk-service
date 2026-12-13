# members

Membership curates the workspace's active working set (`(tracked ∪ include ∪ created) − exclude`). When `PLURNK_MEMBERS_AUTO_ADD` is enabled, `find` lists untracked files as `untracked` (respecting `.gitignore` and `!glob` exclusions on broad directory scans while traversing explicitly targeted ignored or outside-root directories), and reading an existing file on disk or matching inside one admits it as a member (`member_added` notice).

## What makes a file visible

| A file is a member because | How it got there |
| --- | --- |
| git tracks it | Committed or staged (`git ls-files`), refreshed every turn |
| a definition includes it | An enabled `members` path, directory, or glob definition (for example `docs/**` or a directory `docs`, canonicalized to `docs/**` and addressable at `members:///docs/**`; `.` canonicalizes to `**`, and a directory that is a Git repository enrolls its tracked `git ls-files`); exact `!path` exclusions win over all inclusions, while exact path inclusions override `.gitignore` and wildcard `!glob` curation |
| plurnk created it | An accepted `edit`, `copy`, or `move` created it (`PLURNK_SERVICE_FILE_CREATE_SCOPE`); `kill` retires the creation record |

## Confinement

When `PLURNK_SERVICE_PROJECT_ROOT_BASE` confines workspace project roots, `members` definitions and discovery are jailed inside the workspace project root (`403 members-confined`); when `none`, file membership is disabled (`403 project-root-forbidden`).

## When a file you need is not a member

`members` with `{"discover": "build/report.json"}` inspects why a path is or is not visible (or previews what a glob would include/exclude) without adding anything:

| `provenance.kind` | `summary` |
| --- | --- |
| `member` | `` member — tracked by git ``, `` member — included by `docs/**` ``, or `` member — a creation record: plurnk wrote it `` |
| `candidate` | `` not a member — untracked; add this definition to include it `` |
| `excluded` | `` not a member — excluded by `!glob`; only the user can lift it `` |
| `ignored` | `` not a member — git ignores it (`.gitignore` line 4); add this definition to include it `` |
| `absent` | `` absent — no such file under the project root `` |

| `members` arguments | Effect |
| --- | --- |
| `{}` | List definitions with origin (`host`, `service`, or `workspace`), enabledness, and matched file count (also readable via `find` / `read` on `members:///*`). |
| `{"discover": "build/report.json"}` | Explain a path's membership status or preview a directory or glob. |
| `{"path": "build/*.json"}` | Admit one path, directory, or glob (or an array; adding a directory `<dir>` canonicalizes to `<dir>/**` and coalesces piecemeal single-file model rules inside `<dir>/`, or `edit` `members:///build/*.json`). |
| `{"path": "build/*.json", "enabled": false}` | Disable (`false`) or re-enable (`true`) one definition or an array of definitions. |
| `{"path": "build/*.json", "remove": true}` | Remove one workspace definition or purge an entire `<dir>` / `<dir>/**` subtree's workspace rules and creation records (or `kill` `members:///build/*.json`). |

## Concurrent edits

File mutations verify their selected revision at acceptance and return `409 edit-collision` if the file changed on disk.
