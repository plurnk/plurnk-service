// {§client-interactive-commands} {§client-family-commands}
// Canonical per-command and per-family usage/reference blocks shared by `plurnk <subcommand> --help`
// and interactive `/help <verb>` across CLI, Term, and Web.

import { ACTORS_USAGE } from "./ActorsCommand.ts";
import { SCHEDULE_USAGE } from "./ScheduleCommand.ts";

export type CommandUsageSurface = "slash" | "cli";

const adaptLead = (template: string, verb: string, surface: CommandUsageSurface): string => {
    const lead = surface === "cli" ? `plurnk ${verb}` : `/${verb}`;
    return template.replaceAll("{{CMD}}", lead);
};

const USAGE_TEMPLATES: Readonly<Record<string, string>> = Object.freeze({
    help: `usage: {{CMD}} [verb]

Show the grouped command reference, or detailed subcommand and option usage for <verb>.
`,
    version: `usage: {{CMD}}

Print the client package version and connected @plurnk/plurnk-service daemon version.
`,
    update: `usage: {{CMD}}

Refresh the live provider/model catalog on the daemon and print the package upgrade command.
`,
    storage: `usage: {{CMD}} [status|reclaim]

subcommands:
  status                                   Inspect database, workspace, file, and session storage usage and quota state (default).
  reclaim                                  Reclaim disposable caches and incremental SQLite free pages.
`,
    usage: `usage: {{CMD}} [--days <1..366>] [--tz <iana>] [--workspace <name>]

Inspect rolling-window and lifetime request, prompt, session, token, and USD cost accounting.

options:
  --days <1..366>                          Rolling accounting window in days (default 30).
  --tz <iana>                              IANA time zone for daily buckets (e.g. UTC, America/New_York).
  --workspace <name>                       Scope accounting to one workspace instead of the whole daemon.
`,
    models: `usage: {{CMD}} [search...] [options]

Search and page the provider/model catalog.

options:
  --provider <id>                          Filter models by provider identifier (e.g. anthropic, openai, google).
  --sort <order>                           Sort order: selector (default), cost-asc, cost-desc, or context-desc.
  --min-cost <usd>                         Minimum input price in USD per 1M tokens.
  --max-cost <usd>                         Maximum input price in USD per 1M tokens.
  --all                                    Include models from providers missing local credentials.
  --offset <n>                             Skip the first <n> matching models.
  --limit <1..100>                         Maximum models per page.
`,
    mcp: `usage: {{CMD}} [--scope session|workspace|service] [subcommand] [options]

subcommands:
  list [query] [--state <s>] [--posture opt-in] [--origin <o>] [--offset <n>] [--limit <n>]
                                           List configured MCP servers (default).
  discover [query] [--cursor <c>] [--limit <n>]
                                           Browse or search the MCP Registry.
  add <alias> <command|url> [args...] [options]
                                           Register a stdio or Streamable HTTP MCP server.
    --command <exe> [--arg <a>...] [--env K=V...] [--cwd <dir>]
    --url <https-url> [--header 'Name: Value'...]
    --auth <none|bearer|api-key|oauth|wag|client-credentials>
    --bearer <token|\${VAR}> | --api-key <key|\${VAR}> [--api-key-header <Name>]
    --oauth | --wag [--issuer <url>] [--oauth-scope <scope>] [--audience <uri>]
    --client-id <id> --client-secret <secret|\${VAR}> [--client-metadata-url <url>] [--redirect-url <url>]
    --secret <KEY=VALUE>                   Stage encrypted per-server secret(s) (repeatable).
    --skill <name[@sha256]> | --skills <csv|json> | --no-skills
    --opt-in | --active | --posture <active|opt-in>
                                           Set definition posture (workspace or service scope).
  replace <alias> ...                      Update an existing MCP server definition using any add option.
  enable <alias> | disable [--opt-in|--posture <disabled|opt-in>] <alias> | opt-in <alias>
                                           Enable, disable, or mark an MCP server opt-in in the selected scope.
  remove <alias>                           Remove a persisted MCP server definition (or session override).
  secrets [list [alias] | set <alias> <KEY=VALUE...> | unset <alias> [KEY...]]
                                           Inspect or manage encrypted MCP server secret keys.
  skills <alias> [skill] [--include-files] [--verify]
                                           Inspect or verify SEP-2640 skills advertised by an MCP server.
  complete <alias> <prompt|resource> <target> <arg=val>
                                           Query MCP argument completions.
  oauth <alias> [callback-url]             Run interactive OAuth 2.1 PKCE sign-in for an HTTP MCP server.
`,
    skills: `usage: {{CMD}} [--scope session|workspace|service] [subcommand] [options]

subcommands:
  list [query] [--state <s>] [--posture opt-in] [--origin <o>] [--offset <n>] [--limit <n>]
                                           List configured Agent Skills (default).
  discover <source> [--query <q>] [--cursor <c>] [--limit <n>]
                                           Preview skills from a directory, Git URL, archive, or <server>:///skills.
  add <name> <source> [--ref <git-ref>] [--opt-in|--active|--posture <active|opt-in>]
                                           Install or register an Agent Skill.
  replace <name> <source> [--ref <git-ref>] [--opt-in|--active|--posture <active|opt-in>]
                                           Replace an existing Agent Skill definition.
  enable <name> | disable [--opt-in|--posture <disabled|opt-in>] <name> | opt-in <name>
                                           Enable, disable, or mark a skill opt-in in the selected scope.
  remove <name>                            Remove a skill definition (or session override).
`,
    personas: `usage: {{CMD}} [--scope workspace|service] [subcommand] [options]

subcommands:
  list [query] [--state <s>] [--posture opt-in] [--origin <o>] [--offset <n>] [--limit <n>]
                                           List configured persona roles (default).
  discover [source] [--query <q>] [--cursor <c>] [--limit <n>]
                                           Inspect PERSONA.md files or directories.
  add <name> [options]                     Register a persona role from a file or inline definition.
    --source <path>                        Path to PERSONA.md file or directory.
    --title <text>                         Human-readable display title (1..128 chars; 'none' clears on replace).
    --description <text>                   Concise summary of the persona role.
    --body <markdown>                      Inline Markdown system instructions.
    --model <selector>                     Default model alias or provider/model route.
    --effort <level>                       Default reasoning effort level.
    --scopes <csv|json>                    Capability ceiling ("" or "[]" for zero-I/O; 'none' clears on replace).
    --skills <csv|json>                    Skill selector list (*, <alias>, !<alias>; 'none' clears on replace).
    --mcp <csv|json>                       MCP server selector list (*, <alias>, !<alias>; 'none' clears on replace).
    --visibility <workspace|actor>         Session isolation visibility ('none' clears on replace).
    --output-schema <json|@file>           JSON Schema 2020-12 deliverable contract ('none' clears on replace).
    --metadata <json>                      Extension metadata JSON object ('none' clears on replace).
    --opt-in | --active | --posture <active|opt-in>
                                           Set definition posture.
  replace <name> [options]                 Update an existing persona role.
  enable <name> | disable [--opt-in|--posture <disabled|opt-in>] <name> | opt-in <name>
                                           Enable, disable, or mark a persona role opt-in.
  remove <name>                            Remove a persona definition.
`,
    members: `usage: {{CMD}} [subcommand] [options]

subcommands:
  list [query] [--state <s>] [--origin <o>] [--offset <n>] [--limit <n>]
                                           List workspace file membership globs (default).
  discover <path|glob> [--limit <n>]       Preview workspace files matched by a path or glob.
  add <glob...>                            Add one or more gitignore-style globs (leading '!' excludes).
  enable <glob> | disable <glob>           Enable or disable a membership rule.
  remove <glob>                            Remove a membership rule.
`,
    env: `usage: {{CMD}} [--scope session|workspace|service] [subcommand] [options]

subcommands:
  list [query] [--state <s>] [--posture opt-in] [--origin <o>] [--offset <n>] [--limit <n>]
                                           List environment variables in the selected scope (default: session).
  discover [query] [--source <pkg>] [--cursor <c>] [--limit <n>]
                                           Discover declared .env.defaults and .env.example variables.
  set <NAME>=<value> | add <NAME> <value> [--opt-in|--active|--posture <active|opt-in>]
                                           Set or add an environment variable.
  replace <NAME> <value> [--opt-in|--active|--posture <active|opt-in>]
                                           Update an existing environment variable.
  unset <NAME> | remove <NAME>             Remove an environment variable.
  enable <NAME> | disable [--opt-in|--posture <disabled|opt-in>] <NAME> | opt-in <NAME>
                                           Enable, disable, or mark an environment variable opt-in.
  import <path>                            Import KEY=VALUE entries from a local dotenv file (CLI/Term).
`,
    config: `usage: {{CMD}} [--scope session|workspace|service] [list|get|set|unset] [options]

subcommands:
  list [query] [--all]                     List configuration overrides (--all includes default-origin keys).
  get <KEY>                                Inspect the effective value and origin of <KEY>.
  set [--secret] <KEY> <VALUE>             Persist <KEY>=<VALUE> (--secret encrypts in workspace/service secret store).
  unset <KEY>                              Remove the persisted override for <KEY>.
  [<optionId> [<value>]]                   Inspect or set ACP session options (mode, model, thought_level, persona, child).
`,
    read: `usage: {{CMD}} <uri|path|L/T/S[#channel]> [--channel <name>] [--offset <n>]

Read a workspace URI (ops://, mcp:///, skill://, persona://, note://, reasoning://, exec:///,
session://, workspace:///, acp://, schedule:///, log:///, file:///), relative file path, or L/T/S log coordinate
at zero model tokens.
`,
    find: `usage: {{CMD}} <uri-glob|path> [pattern] [--pattern <pat>] [--limit <1..1000>]

Search virtual workspace scheme globs or project files at zero model tokens.
`,
    workspace: `usage: {{CMD}} [name | list | create | sessions | rename | archive | unarchive | delete] [options]

subcommands:
  list [--archived]                        List daemon workspaces (--archived includes archived workspaces).
  create <name> [--project-root <path>|--no-project-root]
                                           Create a named workspace bound to a folder or headless (--no-project-root).
  sessions [<name>] [--archived]           List sessions in the bound or named workspace.
  rename [<from>] <to>                     Rename a workspace's mutable handle.
  archive [<name>]                         Archive a workspace.
  unarchive <name>                         Restore an archived workspace.
  delete <name> [--delete-files]           Permanently delete a workspace (and optionally its managed files).
`,
    workspaces: `usage: {{CMD}} [--archived]

List daemon workspaces (--archived includes archived workspaces).
`,
    session: `usage: {{CMD}} [name | list | new | resume | fork | title | rewind | archive | unarchive | delete] [options]

subcommands:
  list [--archived [include|only]]         List workspace sessions (default excludes archived).
  new                                      Create and bind a new session.
  resume <sessionId>                       Replay and print an existing session transcript.
  fork [<name>]                            Fork the session into a child preserving history.
  title [<sessionId>] <title>              Set or update a session's human-readable title.
  rewind [<sessionId>] <cursor>            Rewind session history and tracked file edits to <cursor>.
  archive [<sessionId>]                    Archive the current or named session.
  unarchive <sessionId>                    Restore an archived session.
  delete <sessionId>                       Delete a session.
`,
    sessions: `usage: {{CMD}} [--archived [include|only]]

List this workspace's sessions as a parent/child tree with live state (--archived includes archived sessions).
`,
    title: `usage: {{CMD}} <title>

Set or update the bound session's human-readable title.
`,
    loops: `usage: {{CMD}}

List the bound session's loops in chronological 1..N order with their opening prompt line.
`,
    loop: `usage: {{CMD}} [n]

Render loop <n> (1..N) in full, or the current loop when <n> is omitted.
`,
    log: `usage: plurnk log read [--loop <id>] [--loop-seq <1..N>] [--last-loops <n>] [--turn <n>] [--limit <n>]

Read canonical SQLite/ACP log entries for the bound session without waking a model turn.
`,
    share: `usage: {{CMD}} [destination] [--format sqlite|digest-tar|atif]

Export an unredacted forensic share bundle (consistent SQLite snapshot, digest tarball, or Harbor ATIF-v1.7 trajectory.json).
When [destination] is omitted, writes a timestamped bundle or trajectory.json in the current directory (or downloads in Web).
`,
    rewind: `usage: {{CMD}} <cursor>

Rewind the bound session's log history and tracked file mutations to <cursor>
(before:<L>/<T>/<S>, after:<L>/<T>/<S>, or <L>/<T>/<S>).
`,
    rename: `usage: {{CMD}} <name>

Rename the bound workspace's mutable handle.
`,
    fork: `usage: {{CMD}} [name]

Fork the bound session into a new child session preserving prior history, and switch to it.
`,
    parent: `usage: {{CMD}}

Switch to the bound session's parent session (Alt+h in Term).
`,
    enter: `usage: {{CMD}}

Switch to the bound session's most recent child session (Alt+l in Term).
`,
    older: `usage: {{CMD}}

Cycle to the next older sibling session (Alt+j in Term).
`,
    newer: `usage: {{CMD}}

Cycle to the next newer sibling session (Alt+k in Term).
`,
    model: `usage: {{CMD}} [selector] [effort]

Inspect the bound session's durable model route, or select a configured alias / <provider>/<model>
and optional reasoning effort in one step.
`,
    child: `usage: {{CMD}} [selector|inherit]

Inspect or set the default model route inherited by delegated child sessions ('inherit' follows parent).
`,
    effort: `usage: {{CMD}} [level]

Inspect or select the bound session's reasoning effort level (e.g. none, minimal, low, medium, high, max, adaptive).
`,
    persona: `usage: {{CMD}} [name|none]

Inspect, select, or clear ('none') the bound session's active persona role.
`,
    mode: `usage: {{CMD}} [review|accept|reject]

Inspect or select the bound session's proposal review policy.
`,
    yolo: `usage: {{CMD}}

Toggle proposal auto-accept between 'review' and 'accept' (Shift+Tab).
`,
    theme: `usage: {{CMD}} [auto|dark|light]

Inspect or select the terminal ground accent palette ('auto' tracks terminal light/dark ground).
`,
    copy: `usage: {{CMD}} [code [n]]

Copy the latest delivered assistant reply to the clipboard, or pass 'code' (and optional 1-based recency index <n>)
to copy the most recent fenced code block.
`,
    import: `usage: {{CMD}} <path>

Read a local file and insert its contents into the interactive composer draft.
`,
    script: `usage: {{CMD}} <path>

Execute a file of Plurnk/MCP statements directly through _plurnk op.exec at zero model turns.
`,
    editor: `usage: {{CMD}}

Open the current composer draft in $VISUAL / $EDITOR (Ctrl+G or Alt+e in Term).
`,
    learn: `usage: {{CMD}} [--scope project|plurnk] [instructions...]

Prompt the session to distill reusable workflow or domain knowledge into a SKILL.md
(.agents/skills/<name>/SKILL.md under --scope project, or $XDG_CONFIG_HOME/plurnk/skills/<name>/SKILL.md under --scope plurnk).
`,
    review: `usage: {{CMD}}

List pending permission proposals and elicitation questions (or focus the inline review queue in Term).
`,
    approve: `usage: {{CMD}} [@<id>] [optionId]

Approve the pending proposal or gate (@<id> may be omitted when exactly one gate is pending).
`,
    accept: `usage: {{CMD}} [@<id>] [optionId]

Accept the pending proposal or gate (@<id> may be omitted when exactly one gate is pending).
`,
    reject: `usage: {{CMD}} [@<id>] [optionId]

Reject or decline the pending proposal or gate (@<id> may be omitted when exactly one gate is pending).
`,
    cancel: `usage: {{CMD}} [@<id>]

Cancel the pending proposal or elicitation (@<id> may be omitted when exactly one gate is pending).
`,
    edit: `usage: {{CMD}} [@<id>] <body...>

Replace a pending proposal's body and accept it (@<id> may be omitted when one permission gate is pending).
`,
    answer: `usage: {{CMD}} [@<id>] <value|json>

Answer a pending elicitation request with a JSON object or plain scalar value coerced against its schema
(@<id> may be omitted when one elicitation gate is pending).
`,
    login: `usage: {{CMD}}

Authenticate with the daemon via OAuth 2.1 PKCE in the system browser and store the grant locally.
`,
    logout: `usage: {{CMD}}

Remove the stored authentication token for the target daemon origin.
`,
    stop: `usage: {{CMD}}

Cancel the active loop and any pending gates on the bound session.
`,
    quit: `usage: {{CMD}}

Exit the interactive terminal session cleanly.
`,
    daemon: `usage: plurnk daemon <start|stop|restart|reload|status|config|backup|host-cache|usage|share|requiem|migrate|update> [options]

subcommands:
  start [--foreground]                     Start the local plurnk-service daemon.
  stop | restart | reload | status         Stop, restart, reload configuration in, or inspect the local daemon.
  config [show|edit|defaults|check|set|unset] [--json]
                                           Inspect or edit local daemon configuration.
  backup [<source.db>] <dest.db> [--force] [--json]
                                           Write a restorable WAL-consistent online SQLite backup snapshot.
  host-cache [--json]                      Prebuild or validate the shared read-only host resource cache offline.
  usage [--days=<n>] [--workspace=<name>] [--tz=<iana>] [--json]
                                           Summarize token and cost accounting across workspaces and models.
  share [<file.db>] [<dest>] [--format=digest|atif] [--requiem]
                                           Export a consistent forensic digest or ATIF-v1.7 trajectory.
  requiem <file.db> <folder>               Add a model-driven forensic interview to an existing digest folder.
  migrate                                  Apply pending database schema migrations in place.
  update                                   Refresh the cached model catalog and print upgrade instructions.
`,
    render: `usage: plurnk render [--width <columns>] [--color <auto|always|never>] [--theme <auto|dark|light>] [--mermaid-timeout-ms <n>]

Render CommonMark/GFM Markdown, tables, LaTeX math, and Mermaid diagrams from stdin to stdout
without contacting a daemon (plain Unicode when piped unless --color=always).
`,
    web: `usage: plurnk web [--app] [--app-id <id>] [--print-url] [--workspace <name>] [--session <name>]

Open or print the Plurnk Web UI URL served by the connected daemon (--app launches a standalone browser window).
`,
    acp: `usage: plurnk acp

Bridge stdio ACPv2 JSON-RPC 2.0 traffic directly to the connected plurnk-service /acp endpoint.
`,
    completion: `usage: plurnk completion <bash|zsh|fish>

Print the static shell completion script for bash, zsh, or fish to stdout without daemon contact.
`,
});

export const COMMAND_USAGE_TOPICS: readonly string[] = Object.freeze(
    [...new Set(["actors", "schedule", ...Object.keys(USAGE_TEMPLATES)])].toSorted(),
);

/**
 * {§client-interactive-commands} Renders detailed per-verb usage text adapted to interactive slash
 * (`/verb`) or standalone CLI (`plurnk verb`) invocation, or `null` when `verb` is unknown.
 */
export const renderCommandUsage = (
    verb: string,
    options?: { readonly surface?: CommandUsageSurface },
): string | null => {
    const surface: CommandUsageSurface = options?.surface ?? "slash";
    const normalized = verb.trim().replace(/^\/+/u, "").toLowerCase();
    if (normalized.length === 0) return null;
    if (normalized === "schedule") {
        return surface === "cli"
            ? SCHEDULE_USAGE.replace(/^usage: \/?schedule\b/u, "usage: plurnk schedule")
            : SCHEDULE_USAGE.replace(/^usage: schedule\b/u, "usage: /schedule");
    }
    if (normalized === "actors") {
        return surface === "cli"
            ? ACTORS_USAGE.replace(/^usage: \/?actors\b/u, "usage: plurnk actors")
            : ACTORS_USAGE.replace(/^usage: actors\b/u, "usage: /actors");
    }
    const template = USAGE_TEMPLATES[normalized];
    if (template === undefined) return null;
    return adaptLead(template, normalized, surface);
};
