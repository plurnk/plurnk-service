# members

Membership curates the workspace's active working set (`(tracked ∪ include ∪ created) − exclude`). Members are lazy channel-less markers (zero packet token cost until `read`). When `PLURNK_MEMBERS_AUTO_ADD` is enabled, `find` lists untracked files as `untracked` (respecting `.gitignore` and `!glob` exclusions on broad directory scans while traversing explicitly targeted ignored or outside-root directories), and reading an existing file on disk, matching inside one, or editing an untracked non-ignored file inside the project root admits it as a member (`member_added` notice).

## What makes a file visible

| A file is a member because | Governing `members` rule |
| --- | --- |
| git tracks it | Default `git:**` (`git ls-files` of the root repository when `PLURNK_SERVICE_GIT_ALLOWED` permits it), or attaching a sibling/nested Git repository directory (`../repo` → `../repo/**`, or `git:../repo/**`), which resolves via `git ls-files` (including tracked dotfiles, respecting `.gitignore`, never crawling `node_modules/` or `dist/`) |
| a definition includes it | Default `**/AGENTS.md` (non-ignored instruction files) and `**/AGENTS.local.md` (local instruction files), or an enabled path, directory, or glob rule (`docs/**`, `docs` canonicalized to `docs/**`, `.` canonicalized to `**`, addressable at `members:///docs/**`); exact `!path` exclusions win over all inclusions, while exact path inclusions override `.gitignore` and wildcard `!glob` curation |
| plurnk created it | An accepted `edit`, `copy`, or `move` (`PLURNK_SERVICE_FILE_CREATE_SCOPE`) registers a workspace rule for the created path when not already covered by an enabled disk-walk rule; `kill` or `remove` retires it |

## Confinement

When `PLURNK_SERVICE_PROJECT_ROOT_BASE` confines workspace project roots, `members` definitions and discovery are jailed inside the workspace project root (`403 members-confined`); when `none`, file membership is disabled (`403 project-root-forbidden`).

## When a file you need is not a member

`members` with `{"discover": "build/report.json"}` inspects why a path is or is not visible (or previews what a glob would include/exclude) without adding anything:

| `provenance.kind` | `summary` |
| --- | --- |
| `member` | `` member — tracked by git (`git:**`) `` or `` member — included by `docs/**` `` |
| `candidate` | `` not a member — untracked; add this definition to include it `` or `` not a member — tracked by git repository '../repo'; add '../repo/**' to attach the repository, or '<path>' for this file alone `` |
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
