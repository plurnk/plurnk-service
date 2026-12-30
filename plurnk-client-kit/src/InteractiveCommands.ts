// {§contract-representations} {§client-interactive-commands} {§client-composer-sigils}
// Browser/Node-neutral interactive client command inventory, composer sigil classifier,
// inline skill prompt-block builder, and multi-token completion state machine.

import { PLURNK_OPS, PROPOSAL_POLICIES, Problems, SESSION_VISIBILITIES, type ProblemDetails } from "@plurnk/plurnk-contracts";
import { ACTORS_POLICY_VALUES, ACTORS_SET_FLAGS, ACTORS_SUBCOMMANDS } from "./ActorsCommand.ts";
import {
    FAMILY_DISCOVER_FLAGS_BY_FAMILY,
    FAMILY_LIST_FLAGS,
    LIST_ORIGINS,
    LIST_POSTURES,
    LIST_STATES,
    MODELS_LIST_FLAGS,
    MODELS_SORT_VALUES,
} from "./CollectionCommand.ts";
import { CONFIG_SCOPES, CONFIG_SUBCOMMANDS } from "./ConfigAndEntryCommands.ts";
import {
    SCHEDULE_ADD_FLAGS,
    SCHEDULE_LIST_EXTRA_FLAGS,
    SCHEDULE_LIST_STATUSES,
} from "./ScheduleCommand.ts";
import { USAGE_FLAGS } from "./UsageFormat.ts";

export type InteractiveCommandCategory =
    | "inspect"
    | "policy"
    | "workspace"
    | "functionality"
    | "compose"
    | "review"
    | "session";

export const INTERACTIVE_COMMAND_CATEGORIES: readonly {
    readonly id: InteractiveCommandCategory;
    readonly label: string;
}[] = Object.freeze([
    { id: "inspect", label: "Inspect" },
    { id: "policy", label: "Policy" },
    { id: "workspace", label: "Workspace" },
    { id: "functionality", label: "Functionality" },
    { id: "compose", label: "Compose" },
    { id: "review", label: "Review" },
    { id: "session", label: "Session" },
]);

export interface InteractiveCommandSpec {
    readonly name: string;
    readonly usage: string;
    readonly summary: string;
    readonly category?: InteractiveCommandCategory;
    readonly settingsSection?: string;
    readonly clientOnly?: "term" | "web";
}

export interface FamilySubcommandSpec {
    readonly value: string;
    readonly description: string;
}

export const PLURNK_BUILTIN_TOOLS: readonly string[] = Object.freeze([
    ...PLURNK_OPS.map((op) => op.toLowerCase()),
    "mcp",
    "skills",
    "personas",
    "members",
    "env",
    "schedule",
    "storage",
    "sh",
    "js",
    "python3",
]);

export const WORKSPACE_URI_SCHEME_PREFIXES: readonly string[] = Object.freeze([
    "ops://",
    "mcp:///",
    "skill://",
    "persona://",
    "note://",
    "reasoning://",
    "exec:///",
    "session://",
    "workspace:///",
    "acp://",
    "log:///",
    "schedule:///",
    "file:///",
]);

export const MCP_AUTH_MODES: readonly string[] = Object.freeze([
    "none",
    "bearer",
    "api-key",
    "oauth",
    "wag",
    "client-credentials",
]);

export const MCP_ADD_FLAGS: readonly FamilySubcommandSpec[] = Object.freeze([
    { value: "--url", description: "Streamable HTTP MCP endpoint URL" },
    { value: "--command", description: "Stdio server executable" },
    { value: "--arg", description: "Stdio server argument (repeatable)" },
    { value: "--env", description: "Stdio environment variable KEY=VALUE (repeatable)" },
    { value: "--cwd", description: "Stdio working directory" },
    { value: "--header", description: "HTTP header 'Name: Value' or Name=Value (repeatable)" },
    { value: "--auth", description: "HTTP auth mode (none|bearer|api-key|oauth|wag|client-credentials)" },
    { value: "--bearer", description: "Bearer token or ${ENV_VAR} reference" },
    { value: "--api-key", description: "API key or ${ENV_VAR} reference" },
    { value: "--api-key-header", description: "API key header name (default X-API-Key)" },
    { value: "--oauth", description: "Enable interactive OAuth 2.1 PKCE" },
    { value: "--wag", description: "Enable Workload Authorization Grant (WAG)" },
    { value: "--issuer", description: "Authorization server issuer URL" },
    { value: "--oauth-scope", description: "OAuth / WAG scope string" },
    { value: "--client-id", description: "Pre-registered OAuth client ID" },
    { value: "--client-secret", description: "OAuth client secret or ${ENV_VAR} reference" },
    { value: "--client-metadata-url", description: "HTTPS Client ID Metadata Document URL" },
    { value: "--redirect-url", description: "Pre-configured OAuth callback URL" },
    { value: "--audience", description: "WAG audience URI" },
    { value: "--secret", description: "Encrypted per-server secret KEY=VALUE (repeatable)" },
    { value: "--skill", description: "Admitted SEP-2640 MCP skill name[@sha256] (repeatable)" },
    { value: "--skills", description: "Comma-separated or JSON MCP skill selection" },
    { value: "--no-skills", description: "Admit no remote MCP skills (plurnkSkills: [])" },
    { value: "--opt-in", description: "Define in opt-in posture without activating automatically" },
    { value: "--active", description: "Define in active posture" },
    { value: "--posture", description: "Definition posture (active or opt-in)" },
]);

export const PERSONAS_ADD_FLAGS: readonly FamilySubcommandSpec[] = Object.freeze([
    { value: "--source", description: "Path to PERSONA.md file or directory" },
    { value: "--title", description: "Human-readable display title (1..128 chars)" },
    { value: "--description", description: "Short persona summary" },
    { value: "--body", description: "Inline Markdown persona instructions" },
    { value: "--model", description: "Default model alias or provider/model" },
    { value: "--effort", description: "Default reasoning effort" },
    { value: "--scopes", description: "Capability ceiling CSV/JSON (\"\" for zero-I/O)" },
    { value: "--skills", description: "Skill selector list (*, <alias>, !<alias>)" },
    { value: "--mcp", description: "MCP server selector list (*, <alias>, !<alias>)" },
    { value: "--visibility", description: "Session isolation visibility (workspace|actor)" },
    { value: "--output-schema", description: "JSON Schema 2020-12 deliverable contract" },
    { value: "--metadata", description: "Extension metadata JSON object" },
    { value: "--opt-in", description: "Define in opt-in posture" },
    { value: "--active", description: "Define in active posture" },
    { value: "--posture", description: "Definition posture (active or opt-in)" },
]);

export const ARCHIVED_FILTER_VALUES: readonly string[] = Object.freeze(["exclude", "include", "only"]);
export const SHARE_FORMAT_VALUES: readonly string[] = Object.freeze(["sqlite", "digest-tar", "atif"]);

export const SESSION_LIFECYCLE_SUBCOMMANDS: readonly FamilySubcommandSpec[] = Object.freeze([
    { value: "archive", description: "Archive the current or named session" },
    { value: "unarchive", description: "Restore an archived session" },
    { value: "title", description: "Set or update a session title" },
]);

export const WORKSPACE_LIFECYCLE_SUBCOMMANDS: readonly FamilySubcommandSpec[] = Object.freeze([
    { value: "create", description: "Create a workspace" },
    { value: "archive", description: "Archive the current or named workspace" },
    { value: "unarchive", description: "Restore an archived workspace" },
]);

export const INTERACTIVE_COMMANDS: readonly (InteractiveCommandSpec & {
    readonly category: InteractiveCommandCategory;
})[] = Object.freeze([
    { name: "help", usage: "/help [verb]", summary: "Show the command index or one command's usage.", category: "inspect", settingsSection: "help" },
    { name: "version", usage: "/version", summary: "Show the client and connected daemon versions.", category: "inspect", settingsSection: "help" },
    { name: "update", usage: "/update", summary: "Update the model catalog and show how to update Plurnk packages.", category: "session" },
    { name: "storage", usage: "/storage [status|reclaim]", summary: "Inspect storage usage or reclaim unused space.", category: "inspect", settingsSection: "service" },
    { name: "usage", usage: "/usage [--days <n>] [--tz <iana>] [--workspace <name>]", summary: "Inspect rolling-window and lifetime token and cost accounting.", category: "inspect", settingsSection: "service" },
    { name: "models", usage: "/models [search] [--provider <id>] [--sort <order>] [--min-cost <usd>] [--max-cost <usd>] [--all] [--offset <n>] [--limit <n>]", summary: "Search the bounded model catalog.", category: "inspect", settingsSection: "models" },
    { name: "workspaces", usage: "/workspaces", summary: "List daemon workspaces (--archived includes archived).", category: "inspect" },
    { name: "sessions", usage: "/sessions", summary: "List this workspace's sessions as a tree, each with its state (--archived includes archived).", category: "inspect" },
    { name: "actors", usage: "/actors [list|set|remove|policy] [options]", summary: "List or manage the workspace actor roster and admission policy.", category: "inspect", settingsSection: "actors" },
    { name: "config", usage: "/config [--scope session|workspace|service] [list|get|set|unset] [KEY] [VALUE]", summary: "Inspect or update session, workspace, or service configuration.", category: "policy", settingsSection: "env" },
    { name: "read", usage: "/read <uri|path|L/T/S> [--channel <name>] [--offset <n>]", summary: "Read a workspace URI, project file, or log row at zero tokens.", category: "inspect" },
    { name: "find", usage: "/find <uri-glob|path> [pattern] [--pattern <pat>] [--limit <n>]", summary: "Search workspace URIs or project files at zero tokens.", category: "inspect" },
    { name: "loops", usage: "/loops", summary: "List this session's loops: each one's number and opening line.", category: "inspect" },
    { name: "loop", usage: "/loop [n]", summary: "Print loop n whole, or the current loop.", category: "inspect" },
    { name: "model", usage: "/model [selector] [effort]", summary: "Inspect or select this session's durable model, and its effort with it.", category: "policy", settingsSection: "session" },
    { name: "child", usage: "/child [selector|inherit]", summary: "Inspect or select the inherited child model.", category: "policy", settingsSection: "session" },
    { name: "effort", usage: "/effort [policy]", summary: "Inspect or select reasoning effort.", category: "policy", settingsSection: "session" },
    { name: "persona", usage: "/persona [name|none]", summary: "Inspect, select, or clear this session's persona role.", category: "policy", settingsSection: "session" },
    { name: "mode", usage: "/mode [review|accept|reject]", summary: "Inspect or select this session's proposal review mode.", category: "policy", settingsSection: "session" },
    { name: "yolo", usage: "/yolo", summary: "Toggle proposal auto-accept (Shift-Tab).", category: "policy" },
    { name: "theme", usage: "/theme [auto|dark|light]", summary: "Inspect or select the terminal color theme.", category: "policy", clientOnly: "term" },
    { name: "workspace", usage: "/workspace [name|create|archive|unarchive]", summary: "Open, create, archive, or restore a workspace.", category: "workspace", settingsSection: "workspace" },
    { name: "rename", usage: "/rename <name>", summary: "Rename this workspace's mutable handle.", category: "workspace", settingsSection: "workspace" },
    { name: "share", usage: "/share [destination] [--format sqlite|digest-tar|atif]", summary: "Write a workspace share bundle or ATIF trajectory.", category: "workspace" },
    { name: "rewind", usage: "/rewind <cursor>", summary: "Rewind the bound session's history and file mutations to a cursor.", category: "workspace" },
    { name: "session", usage: "/session [name|archive|unarchive|title]", summary: "Show, switch, create, archive, restore, or title a session.", category: "workspace", settingsSection: "session" },
    { name: "title", usage: "/title <title>", summary: "Set or update this session's human-readable title.", category: "workspace", settingsSection: "session" },
    { name: "fork", usage: "/fork [name]", summary: "Fork this session into a child that keeps its history, and go there.", category: "workspace" },
    { name: "parent", usage: "/parent", summary: "Hop to the bound session's parent (Alt-h).", category: "workspace" },
    { name: "enter", usage: "/enter", summary: "Hop into the bound session's newest child (Alt-l).", category: "workspace" },
    { name: "older", usage: "/older", summary: "Hop to the next older sibling session, wrapping (Alt-j).", category: "workspace" },
    { name: "newer", usage: "/newer", summary: "Hop to the next newer sibling session, wrapping (Alt-k).", category: "workspace" },
    { name: "mcp", usage: "/mcp [--scope session|workspace|service] [subcommand]", summary: "List or manage MCP servers.", category: "functionality", settingsSection: "mcp" },
    { name: "skills", usage: "/skills [--scope session|workspace|service] [subcommand]", summary: "List or manage Agent Skills.", category: "functionality", settingsSection: "skills" },
    { name: "members", usage: "/members [subcommand]", summary: "List or manage file members.", category: "functionality", settingsSection: "members" },
    { name: "env", usage: "/env [--scope session|workspace|service] [subcommand]", summary: "Manage session, workspace, or service environment defaults.", category: "functionality", settingsSection: "env" },
    { name: "schedule", usage: "/schedule [subcommand]", summary: "List or manage schedules and macros.", category: "functionality", settingsSection: "schedule" },
    { name: "personas", usage: "/personas [--scope workspace|service] [subcommand]", summary: "List or manage persona roles.", category: "functionality", settingsSection: "personas" },
    { name: "copy", usage: "/copy [code]", summary: "Copy the last delivered reply or fenced code block to the clipboard.", category: "compose" },
    { name: "import", usage: "/import <path>", summary: "Insert a local file into the composer.", category: "compose", clientOnly: "term" },
    { name: "script", usage: "/script <path>", summary: "Submit MCP expressions through op.exec.", category: "compose", clientOnly: "term" },
    { name: "editor", usage: "/editor", summary: "Compose the current value in $EDITOR.", category: "compose", clientOnly: "term" },
    { name: "review", usage: "/review", summary: "Inspect pending proposals or questions.", category: "review" },
    { name: "approve", usage: "/approve [@<id>] [optionId]", summary: "Approve the identified proposal or gate.", category: "review" },
    { name: "accept", usage: "/accept [@<id>] [optionId]", summary: "Accept the identified proposal or gate.", category: "review" },
    { name: "reject", usage: "/reject [@<id>] [optionId]", summary: "Reject the identified proposal or gate.", category: "review" },
    { name: "cancel", usage: "/cancel [@<id>]", summary: "Cancel the identified proposal or question.", category: "review" },
    { name: "edit", usage: "/edit [@<id>] <body...>", summary: "Edit and accept the identified proposal.", category: "review" },
    { name: "answer", usage: "/answer [@<id>] <json>", summary: "Answer the identified elicitation or question.", category: "review" },
    { name: "login", usage: "/login", summary: "Sign in to the daemon through the browser and keep the grant.", category: "session", clientOnly: "term" },
    { name: "logout", usage: "/logout", summary: "Forget the stored token for this daemon.", category: "session" },
    { name: "learn", usage: "/learn [--scope project|plurnk] [instructions]", summary: "Distill reusable workflow from this session into a SKILL.md.", category: "compose" },
    { name: "stop", usage: "/stop", summary: "Cancel the running loop.", category: "session" },
    { name: "quit", usage: "/quit", summary: "Exit the interactive client.", category: "session", clientOnly: "term" },
]);

export const FAMILY_SUBCOMMANDS_BY_FAMILY: Readonly<Record<string, readonly FamilySubcommandSpec[]>> = Object.freeze({
    mcp: Object.freeze([
        { value: "list", description: "List definitions" },
        { value: "discover", description: "Discover candidates" },
        { value: "add", description: "Add definition" },
        { value: "replace", description: "Replace definition" },
        { value: "enable", description: "Enable definition" },
        { value: "disable", description: "Disable definition" },
        { value: "opt-in", description: "Mark definition opt-in" },
        { value: "remove", description: "Remove definition" },
        { value: "secrets", description: "Manage encrypted MCP server keys" },
        { value: "skills", description: "Inspect MCP server skills" },
        { value: "complete", description: "Complete MCP prompt or resource" },
        { value: "oauth", description: "Authorize MCP server" },
        { value: "--scope", description: "Select session, workspace, or service scope" },
    ]),
    skills: Object.freeze([
        { value: "list", description: "List definitions" },
        { value: "discover", description: "Discover candidates" },
        { value: "add", description: "Add definition" },
        { value: "replace", description: "Replace definition" },
        { value: "enable", description: "Enable definition" },
        { value: "disable", description: "Disable definition" },
        { value: "opt-in", description: "Mark definition opt-in" },
        { value: "remove", description: "Remove definition" },
        { value: "--scope", description: "Select session, workspace, or service scope" },
    ]),
    personas: Object.freeze([
        { value: "list", description: "List definitions" },
        { value: "discover", description: "Discover candidates" },
        { value: "add", description: "Add definition" },
        { value: "replace", description: "Replace definition" },
        { value: "enable", description: "Enable definition" },
        { value: "disable", description: "Disable definition" },
        { value: "opt-in", description: "Mark definition opt-in" },
        { value: "remove", description: "Remove definition" },
        { value: "--scope", description: "Select workspace or service scope" },
    ]),
    members: Object.freeze([
        { value: "list", description: "List definitions" },
        { value: "discover", description: "Discover candidates" },
        { value: "add", description: "Add definition" },
        { value: "enable", description: "Enable definition" },
        { value: "disable", description: "Disable definition" },
        { value: "remove", description: "Remove definition" },
    ]),
    env: Object.freeze([
        { value: "list", description: "List variables" },
        { value: "discover", description: "Discover variables" },
        { value: "add", description: "Add variable" },
        { value: "replace", description: "Replace variable" },
        { value: "set", description: "Set NAME=value" },
        { value: "unset", description: "Remove variable" },
        { value: "enable", description: "Enable variable" },
        { value: "disable", description: "Disable variable" },
        { value: "opt-in", description: "Mark variable opt-in" },
        { value: "remove", description: "Remove variable" },
        { value: "import", description: "Import dotenv file" },
        { value: "--scope", description: "Select session, workspace, or service scope" },
    ]),
    schedule: Object.freeze([
        { value: "list", description: "List schedules and macros" },
        { value: "show", description: "Inspect one schedule or macro" },
        { value: "inspect", description: "Inspect one schedule or macro" },
        { value: "discover", description: "Show clock or preview rule occurrences" },
        { value: "add", description: "Add a prompt schedule or macro" },
        { value: "replace", description: "Replace an existing schedule or macro" },
        { value: "run", description: "Trigger a schedule or macro now" },
        { value: "review", description: "Submit an obligation for review" },
        { value: "done", description: "Mark an obligation done" },
        { value: "fail", description: "Mark an obligation failed" },
        { value: "reopen", description: "Reopen a completed obligation" },
        { value: "enable", description: "Enable a schedule" },
        { value: "disable", description: "Disable a schedule" },
        { value: "opt-in", description: "Mark a schedule opt-in" },
        { value: "remove", description: "Remove a schedule" },
    ]),
});

export interface InteractiveCompletionItem {
    readonly value: string;
    readonly description: string;
    readonly trailingSpace: boolean;
}

export interface InteractiveCompletionResult {
    readonly suggestions: readonly InteractiveCompletionItem[];
    readonly prefix: string;
}

export interface InteractiveCompletionSnapshot {
    readonly surface?: "term" | "web";
    readonly projectRoot?: string | null;
    readonly models?: readonly string[];
    readonly efforts?: readonly string[];
    readonly effortsForModel?: (selector: string) => readonly string[] | null | undefined;
    readonly personas?: readonly string[];
    readonly familyAliases?: Readonly<Record<string, readonly string[]>>;
    readonly mcpTools?: Readonly<Record<string, readonly string[]>>;
    readonly actorIds?: readonly string[];
    readonly sessionNames?: readonly string[];
    readonly archivedSessionNames?: readonly string[];
    readonly workspaceNames?: readonly string[];
    readonly archivedWorkspaceNames?: readonly string[];
    readonly pendingGateIds?: readonly string[];
    readonly loopSequences?: readonly string[];
    readonly skills?: readonly { readonly name: string; readonly description?: string }[];
    readonly advertisedCommands?: readonly { readonly name: string; readonly description?: string }[];
    readonly promptSuggestions?: readonly string[];
}

const filterPrefix = (
    candidates: readonly string[],
    frag: string,
    describe: (value: string) => string,
    trailingSpace: (value: string) => boolean = () => false,
): InteractiveCompletionResult => {
    const lower = frag.toLowerCase();
    const hits = candidates.filter((c) => c.toLowerCase().startsWith(lower));
    return {
        suggestions: hits.map((value) => ({
            value,
            description: describe(value),
            trailingSpace: trailingSpace(value),
        })),
        prefix: frag,
    };
};

export const completeInteractiveCommand = (
    line: string,
    snapshot: InteractiveCompletionSnapshot = {},
): InteractiveCompletionResult => {
    if (line.length === 0) {
        const prompts = snapshot.promptSuggestions ?? [];
        if (prompts.length === 0) return { suggestions: [], prefix: "" };
        return {
            suggestions: prompts.map((value) => ({
                value,
                description: "suggested prompt",
                trailingSpace: false,
            })),
            prefix: "",
        };
    }

    if (line.trimStart().startsWith(": ")) {
        return { suggestions: [], prefix: line };
    }

    const surface = snapshot.surface ?? "term";
    const visibleCommands = INTERACTIVE_COMMANDS.filter((c) =>
        surface === "web" ? c.clientOnly !== "term" : c.clientOnly !== "web",
    );

    const rootMatch = /^\/([-\w:]*)$/u.exec(line);
    if (rootMatch !== null) {
        const typed = rootMatch[1].toLowerCase();
        const seen = new Set<string>();
        const merged: InteractiveCompletionItem[] = [];
        for (const c of visibleCommands) {
            if (!c.name.startsWith(typed)) continue;
            seen.add(c.name);
            merged.push({
                value: `/${c.name}`,
                description: c.summary,
                trailingSpace: c.usage.includes(" "),
            });
        }
        for (const adv of snapshot.advertisedCommands ?? []) {
            if (seen.has(adv.name) || !adv.name.toLowerCase().startsWith(typed)) continue;
            seen.add(adv.name);
            merged.push({
                value: `/${adv.name}`,
                description: adv.description ?? "command",
                trailingSpace: true,
            });
        }
        merged.sort((a, b) => (a.value === `/${typed}` ? 0 : 1) - (b.value === `/${typed}` ? 0 : 1));
        return { suggestions: merged, prefix: line };
    }

    const helpMatch = /^\/help\s+(\w*)$/u.exec(line);
    if (helpMatch !== null) {
        const summaryByName = new Map(visibleCommands.map((c) => [c.name, c.summary]));
        return filterPrefix(
            [...summaryByName.keys()],
            helpMatch[1],
            (v) => summaryByName.get(v) ?? "command",
        );
    }

    const learnScopeMatch = /^\/learn\s+--scope(?:\s+|=)(\w*)$/u.exec(line);
    if (learnScopeMatch !== null) {
        const scopes = snapshot.projectRoot === null ? ["plurnk"] : ["project", "plurnk"];
        return filterPrefix(
            scopes,
            learnScopeMatch[1],
            (v) => (v === "plurnk" ? "user-wide Plurnk skills" : "project .agents/skills"),
            () => true,
        );
    }

    const learnFlagMatch = /^\/learn\s+(--\w*)$/u.exec(line);
    if (learnFlagMatch !== null) {
        return filterPrefix(["--scope"], learnFlagMatch[1], () => "skill target scope", () => true);
    }

    // /actors completions
    const actorsPolicyMatch = /^\/actors\s+policy\s+([-\w]*)$/u.exec(line);
    if (actorsPolicyMatch !== null) {
        return filterPrefix(ACTORS_POLICY_VALUES, actorsPolicyMatch[1], () => "actor admission policy");
    }
    const actorsListFlagMatch = /^\/actors\s+list\s+(--[-\w]*)$/u.exec(line);
    if (actorsListFlagMatch !== null) {
        return filterPrefix(["--all"], actorsListFlagMatch[1], () => "include inactive actors");
    }
    const actorsSetFlagMatch = /^\/actors\s+set\s+\S+(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (actorsSetFlagMatch !== null) {
        const descByFlag = new Map(ACTORS_SET_FLAGS.map((f) => [f.value, f.description]));
        return filterPrefix(
            ACTORS_SET_FLAGS.map((f) => f.value),
            actorsSetFlagMatch[1],
            (v) => descByFlag.get(v) ?? "actors set option",
            (v) => v !== "--active" && v !== "--inactive" && v !== "--replace",
        );
    }
    const actorsIdMatch = /^\/actors\s+(set|remove)\s+(\S*)$/u.exec(line);
    if (actorsIdMatch !== null && !actorsIdMatch[2].startsWith("--")) {
        const actorIds = snapshot.actorIds ?? [];
        if (actorIds.length > 0) {
            return filterPrefix(
                actorIds,
                actorsIdMatch[2],
                () => "workspace actor",
                () => actorsIdMatch[1] === "set",
            );
        }
    }
    const actorsSubMatch = /^\/actors\s+([-\w]*)$/u.exec(line);
    if (actorsSubMatch !== null) {
        const descBySub = new Map(ACTORS_SUBCOMMANDS.map((s) => [s.value, s.description]));
        return filterPrefix(
            ACTORS_SUBCOMMANDS.map((s) => s.value),
            actorsSubMatch[1],
            (v) => descBySub.get(v) ?? "actors subcommand",
            (v) => v !== "list",
        );
    }

    // /config completions
    const configScopeMatch = /^\/config\s+(?:.*\s+)?--scope(?:\s+|=)(\w*)$/u.exec(line);
    if (configScopeMatch !== null) {
        return filterPrefix(
            CONFIG_SCOPES,
            configScopeMatch[1],
            (v) => `${v}-tier configuration`,
            () => true,
        );
    }
    const configSubMatch = /^\/config\s+(?:--scope(?:=|\s+)(?:session|workspace|service)\s+)?([-\w]*)$/u.exec(line);
    if (configSubMatch !== null) {
        const descBySub = new Map(CONFIG_SUBCOMMANDS.map((s) => [s.value, s.description]));
        return filterPrefix(
            CONFIG_SUBCOMMANDS.map((s) => s.value),
            configSubMatch[1],
            (v) => descBySub.get(v) ?? "config command",
            (v) => v !== "list" && v !== "--all",
        );
    }
    const configSetFlagMatch = /^\/config\s+(?:--scope(?:=|\s+)(?:session|workspace|service)\s+)?set\s+(--[-\w]*)$/u.exec(line);
    if (configSetFlagMatch !== null) {
        return filterPrefix(["--secret"], configSetFlagMatch[1], () => "encrypt value in secret store", () => true);
    }

    // /read and /find completions
    const readFlagMatch = /^\/read\s+\S+(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (readFlagMatch !== null) {
        return filterPrefix(["--channel", "--offset"], readFlagMatch[1], () => "read option", () => true);
    }
    const readTargetMatch = /^\/read\s+([a-zA-Z0-9+.:/-]*)$/u.exec(line);
    if (readTargetMatch !== null && !readTargetMatch[1].includes("://")) {
        return filterPrefix(WORKSPACE_URI_SCHEME_PREFIXES, readTargetMatch[1], () => "workspace URI scheme");
    }
    const findFlagMatch = /^\/find\s+\S+(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (findFlagMatch !== null) {
        return filterPrefix(["--pattern", "--limit"], findFlagMatch[1], () => "find option", () => true);
    }
    const findTargetMatch = /^\/find\s+([a-zA-Z0-9+.:/-]*)$/u.exec(line);
    if (findTargetMatch !== null && !findTargetMatch[1].includes("://")) {
        return filterPrefix(WORKSPACE_URI_SCHEME_PREFIXES, findTargetMatch[1], () => "workspace URI scheme");
    }

    const familyScopeMatch = /^\/(mcp|skills|personas|env)\s+--scope(?:\s+|=)(\w*)$/u.exec(line);
    if (familyScopeMatch !== null) {
        const family = familyScopeMatch[1];
        const scopes =
            family === "env" || family === "mcp" || family === "skills"
                ? ["session", "workspace", "service"]
                : ["workspace", "service"];
        return filterPrefix(
            scopes,
            familyScopeMatch[2],
            (v) => (
                v === "service"
                    ? "daemon-wide service defaults"
                    : v === "workspace"
                        ? "workspace defaults"
                        : "session selection overrides"
            ),
            () => true,
        );
    }

    const mcpSecretsSubMatch = /^\/mcp\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?secrets\s+([-\w]*)$/u.exec(line);
    if (mcpSecretsSubMatch !== null) {
        const secSubs = [
            { value: "list", description: "List configured MCP secret key names" },
            { value: "set", description: "Set encrypted KEY=VALUE secret(s) on an MCP server" },
            { value: "unset", description: "Remove encrypted secret key(s) from an MCP server" },
        ];
        const descBySub = new Map(secSubs.map((s) => [s.value, s.description]));
        return filterPrefix(
            secSubs.map((s) => s.value),
            mcpSecretsSubMatch[1],
            (v) => descBySub.get(v) ?? "secrets subcommand",
            () => true,
        );
    }

    const mcpSecretsAliasMatch = /^\/mcp\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?secrets\s+(list|set|unset)\s+(\S*)$/u.exec(line);
    if (mcpSecretsAliasMatch !== null) {
        const secVerb = mcpSecretsAliasMatch[1];
        const aliases = snapshot.familyAliases?.mcp ?? [];
        return filterPrefix(
            aliases,
            mcpSecretsAliasMatch[2],
            () => "mcp definition",
            () => secVerb !== "list",
        );
    }

    const mcpAuthModeMatch = /^\/mcp\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?(?:add|replace)\s+\S+(?:\s+.*)?\s+--auth(?:\s+|=)([-\w]*)$/u.exec(line);
    if (mcpAuthModeMatch !== null) {
        return filterPrefix(MCP_AUTH_MODES, mcpAuthModeMatch[1], () => "MCP HTTP auth mode", () => true);
    }

    const mcpAddFlagMatch = /^\/mcp\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?(?:add|replace)\s+\S+(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (mcpAddFlagMatch !== null) {
        const descByFlag = new Map(MCP_ADD_FLAGS.map((f) => [f.value, f.description]));
        return filterPrefix(
            MCP_ADD_FLAGS.map((f) => f.value),
            mcpAddFlagMatch[1],
            (v) => descByFlag.get(v) ?? "mcp option",
            (v) => v !== "--oauth" && v !== "--wag" && v !== "--no-skills" && v !== "--opt-in" && v !== "--active",
        );
    }

    const personaVisMatch = /^\/personas\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?(?:add|replace)\s+\S+(?:\s+.*)?\s+--visibility(?:\s+|=)([-\w]*)$/u.exec(line);
    if (personaVisMatch !== null) {
        return filterPrefix(SESSION_VISIBILITIES, personaVisMatch[1], () => "persona session visibility", () => true);
    }

    const personaEffortFlagMatch = /^\/personas\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?(?:add|replace)\s+\S+(?:\s+.*)?\s+--effort(?:\s+|=)([-\w]*)$/u.exec(line);
    if (personaEffortFlagMatch !== null) {
        return filterPrefix(snapshot.efforts ?? [], personaEffortFlagMatch[1], () => "reasoning effort", () => true);
    }

    const personaModelFlagMatch = /^\/personas\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?(?:add|replace)\s+\S+(?:\s+.*)?\s+--model(?:\s+|=)(\S*)$/u.exec(line);
    if (personaModelFlagMatch !== null) {
        return filterPrefix(snapshot.models ?? [], personaModelFlagMatch[1], () => "model", () => true);
    }

    const personaAddFlagMatch = /^\/personas\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?(?:add|replace)\s+\S+(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (personaAddFlagMatch !== null) {
        const descByFlag = new Map(PERSONAS_ADD_FLAGS.map((f) => [f.value, f.description]));
        return filterPrefix(
            PERSONAS_ADD_FLAGS.map((f) => f.value),
            personaAddFlagMatch[1],
            (v) => descByFlag.get(v) ?? "personas option",
            (v) => v !== "--opt-in" && v !== "--active",
        );
    }

    const familyMatch = /^\/(mcp|skills|personas|members|env|schedule)\s+(?:--scope(?:=|\s+)(session|workspace|service)\s+)?([-\w]*)$/u.exec(line);
    if (familyMatch !== null) {
        const family = familyMatch[1];
        const activeScope = familyMatch[2];
        const isSessionSelectionOnly =
            activeScope === "session" && (family === "mcp" || family === "skills");
        const subs = (FAMILY_SUBCOMMANDS_BY_FAMILY[family] ?? []).filter(
            (s) =>
                !(surface === "web" && family === "env" && s.value === "import") &&
                (!isSessionSelectionOnly ||
                    s.value === "list" ||
                    s.value === "enable" ||
                    s.value === "disable" ||
                    s.value === "remove"),
        );
        const descBySub = new Map(subs.map((s) => [s.value, s.description]));
        return filterPrefix(
            subs.map((s) => s.value),
            familyMatch[3],
            (v) => descBySub.get(v) ?? "subcommand",
            (v) => v !== "list",
        );
    }

    const familyAliasMatch = /^\/(mcp|skills|personas|members|env|schedule)\s+(?:--scope(?:=|\s+)(?:session|workspace|service)\s+)?(show|inspect|replace|enable|disable|opt-in|remove|unset|oauth|skills|run|done|reopen)\s+(\S*)$/u.exec(line);
    if (familyAliasMatch !== null) {
        const family = familyAliasMatch[1];
        const sub = familyAliasMatch[2];
        const validForFamily =
            ((sub !== "show" && sub !== "inspect") || family === "schedule")
            && (sub !== "replace" || family !== "members")
            && (sub !== "opt-in" || family !== "members");
        if (validForFamily) {
            const aliases = snapshot.familyAliases?.[family] ?? [];
            return filterPrefix(
                aliases,
                familyAliasMatch[3],
                () => `${family} definition`,
                () => sub === "replace",
            );
        }
    }

    const familyListStateMatch = /^\/(mcp|skills|personas|members|env|schedule)\s+(?:--scope(?:=|\s+)(?:session|workspace|service)\s+)?(?:list\s+)?(?:.*\s+)?--state(?:\s+|=)([-\w]*)$/u.exec(line);
    if (familyListStateMatch !== null) {
        return filterPrefix(LIST_STATES, familyListStateMatch[2], () => "definition state", () => true);
    }

    const familyAddPostureMatch = /^\/(mcp|skills|personas|env|schedule)\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?(?:add|replace|set)\s+(?:.*\s+)?--posture(?:\s+|=)([-\w]*)$/u.exec(line);
    if (familyAddPostureMatch !== null) {
        return filterPrefix(["active", "opt-in"], familyAddPostureMatch[2], () => "definition posture", () => true);
    }

    const familyDisablePostureMatch = /^\/(mcp|skills|personas|env|schedule)\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?disable\s+(?:.*\s+)?--posture(?:\s+|=)([-\w]*)$/u.exec(line);
    if (familyDisablePostureMatch !== null) {
        return filterPrefix(["disabled", "opt-in"], familyDisablePostureMatch[2], () => "disable posture", () => true);
    }

    const familyListPostureMatch = /^\/(mcp|skills|personas|members|env|schedule)\s+(?:--scope(?:=|\s+)(?:session|workspace|service)\s+)?(?:list\s+)?(?:.*\s+)?--posture(?:\s+|=)([-\w]*)$/u.exec(line);
    if (familyListPostureMatch !== null) {
        return filterPrefix(LIST_POSTURES, familyListPostureMatch[2], () => "definition posture", () => true);
    }

    const scheduleListStatusMatch = /^\/schedule\s+(?:list\s+)?(?:.*\s+)?--status(?:\s+|=)([-\w]*)$/u.exec(line);
    if (scheduleListStatusMatch !== null) {
        return filterPrefix(SCHEDULE_LIST_STATUSES, scheduleListStatusMatch[1], () => "obligation status", () => true);
    }

    const familyListOriginMatch = /^\/(mcp|skills|personas|members|env|schedule)\s+(?:--scope(?:=|\s+)(?:session|workspace|service)\s+)?(?:list\s+)?(?:.*\s+)?--origin(?:\s+|=)([-\w]*)$/u.exec(line);
    if (familyListOriginMatch !== null) {
        return filterPrefix(LIST_ORIGINS, familyListOriginMatch[2], () => "definition origin", () => true);
    }

    const familyListFlagMatch = /^\/(mcp|skills|personas|members|env|schedule)\s+(?:--scope(?:=|\s+)(?:session|workspace|service)\s+)?list(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (familyListFlagMatch !== null) {
        const flags = familyListFlagMatch[1] === "schedule"
            ? [...FAMILY_LIST_FLAGS, ...SCHEDULE_LIST_EXTRA_FLAGS]
            : FAMILY_LIST_FLAGS;
        const descByFlag = new Map(flags.map((f) => [f.value, f.description]));
        return filterPrefix(
            flags.map((f) => f.value),
            familyListFlagMatch[2],
            (v) => descByFlag.get(v) ?? "list option",
            (v) => v !== "--exhausted" && v !== "--no-exhausted",
        );
    }

    const familyDiscoverFlagMatch = /^\/(mcp|skills|personas|members|env|schedule)\s+(?:--scope(?:=|\s+)(?:session|workspace|service)\s+)?discover(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (familyDiscoverFlagMatch !== null) {
        const flags = FAMILY_DISCOVER_FLAGS_BY_FAMILY[familyDiscoverFlagMatch[1]] ?? [];
        const descByFlag = new Map(flags.map((f) => [f.value, f.description]));
        return filterPrefix(
            flags.map((f) => f.value),
            familyDiscoverFlagMatch[2],
            (v) => descByFlag.get(v) ?? "discover option",
            () => true,
        );
    }

    const scheduleFlagMatch = /^\/schedule\s+(?:add|replace)\s+\S+(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (scheduleFlagMatch !== null) {
        const descByFlag = new Map(SCHEDULE_ADD_FLAGS.map((f) => [f.value, f.description]));
        return filterPrefix(
            SCHEDULE_ADD_FLAGS.map((f) => f.value),
            scheduleFlagMatch[1],
            (v) => descByFlag.get(v) ?? "schedule option",
            (v) =>
                v !== "--manual"
                && v !== "--once"
                && v !== "--catchup"
                && v !== "--no-catchup"
                && v !== "--sticky"
                && v !== "--no-sticky"
                && v !== "--ephemeral"
                && v !== "--no-ephemeral"
                && v !== "--opt-in"
                && v !== "--active",
        );
    }

    const gateMatch = /^\/(approve|accept|reject|cancel|edit|answer)\s+@?([0-9a-f]*)$/iu.exec(line);
    if (gateMatch !== null) {
        const verb = gateMatch[1].toLowerCase();
        const typed = gateMatch[2].toLowerCase();
        const tokenPrefix = line.slice(line.lastIndexOf(" ") + 1);
        const ids = (snapshot.pendingGateIds ?? [])
            .filter((id) => id.toLowerCase().startsWith(typed))
            .map((id) => `@${id}`);
        return {
            suggestions: ids.map((value) => ({
                value,
                description: "pending gate",
                trailingSpace: verb === "edit" || verb === "answer",
            })),
            prefix: tokenPrefix,
        };
    }

    const loopMatch = /^\/loop\s+(\d*)$/u.exec(line);
    if (loopMatch !== null) {
        return filterPrefix(snapshot.loopSequences ?? [], loopMatch[1], () => "loop");
    }

    const copyMatch = /^\/copy\s+([-\w]*)$/u.exec(line);
    if (copyMatch !== null) {
        return filterPrefix(["code"], copyMatch[1], () => "copy the most recent fenced code block");
    }

    const usageWorkspaceMatch = /^\/usage(?:\s+.*)?\s+--workspace(?:\s+|=)(\S*)$/u.exec(line);
    if (usageWorkspaceMatch !== null) {
        return filterPrefix(snapshot.workspaceNames ?? [], usageWorkspaceMatch[1], () => "workspace", () => true);
    }

    const usageFlagMatch = /^\/usage(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (usageFlagMatch !== null) {
        const descByFlag = new Map(USAGE_FLAGS.map((f) => [f.value, f.description]));
        return filterPrefix(
            USAGE_FLAGS.map((f) => f.value),
            usageFlagMatch[1],
            (v) => descByFlag.get(v) ?? "usage option",
            () => true,
        );
    }

    const shareFormatMatch = /^\/share(?:\s+.*)?\s+--format(?:\s+|=)([-\w]*)$/u.exec(line);
    if (shareFormatMatch !== null) {
        return filterPrefix(SHARE_FORMAT_VALUES, shareFormatMatch[1], () => "share bundle format");
    }

    const shareFlagMatch = /^\/share(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (shareFlagMatch !== null) {
        return filterPrefix(["--format"], shareFlagMatch[1], () => "share bundle format (sqlite or digest-tar)", () => true);
    }

    const sessionsArchivedValMatch = /^\/sessions\s+--archived(?:\s+|=)([-\w]*)$/u.exec(line);
    if (sessionsArchivedValMatch !== null) {
        return filterPrefix(["include", "only"], sessionsArchivedValMatch[1], () => "archived session filter");
    }

    const sessionsFlagMatch = /^\/sessions\s+(--[-\w]*)$/u.exec(line);
    if (sessionsFlagMatch !== null) {
        return filterPrefix(["--archived"], sessionsFlagMatch[1], () => "include or filter archived sessions");
    }

    const workspacesFlagMatch = /^\/workspaces\s+(--[-\w]*)$/u.exec(line);
    if (workspacesFlagMatch !== null) {
        return filterPrefix(["--archived"], workspacesFlagMatch[1], () => "include archived workspaces");
    }

    const sessionLifecycleTargetMatch = /^\/session\s+(archive|unarchive|title)\s+(\S*)$/u.exec(line);
    if (sessionLifecycleTargetMatch !== null) {
        const sub = sessionLifecycleTargetMatch[1];
        const candidates =
            sub === "unarchive"
                ? (snapshot.archivedSessionNames ?? snapshot.sessionNames ?? [])
                : (snapshot.sessionNames ?? []);
        return filterPrefix(
            candidates,
            sessionLifecycleTargetMatch[2],
            () => "session",
            () => sub === "title",
        );
    }

    const sessionMatch = /^\/session\s+(\S*)$/u.exec(line);
    if (sessionMatch !== null) {
        const subDesc = new Map(SESSION_LIFECYCLE_SUBCOMMANDS.map((s) => [s.value, s.description]));
        const subValues = SESSION_LIFECYCLE_SUBCOMMANDS.map((s) => s.value);
        const sessions = (snapshot.sessionNames ?? []).filter((name) => !subDesc.has(name));
        return filterPrefix(
            [...subValues, ...sessions],
            sessionMatch[1],
            (v) => subDesc.get(v) ?? "session",
            (v) => subDesc.has(v),
        );
    }

    const workspaceCreateFlagMatch = /^\/workspace\s+create\s+\S+(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (workspaceCreateFlagMatch !== null) {
        return filterPrefix(
            ["--project-root", "--no-project-root"],
            workspaceCreateFlagMatch[1],
            (v) => (v === "--no-project-root" ? "create a headless workspace" : "bind workspace to folder path"),
            (v) => v === "--project-root",
        );
    }

    const workspaceLifecycleTargetMatch = /^\/workspace\s+(archive|unarchive)\s+(\S*)$/u.exec(line);
    if (workspaceLifecycleTargetMatch !== null) {
        const sub = workspaceLifecycleTargetMatch[1];
        const candidates =
            sub === "unarchive"
                ? (snapshot.archivedWorkspaceNames ?? snapshot.workspaceNames ?? [])
                : (snapshot.workspaceNames ?? []);
        return filterPrefix(candidates, workspaceLifecycleTargetMatch[2], () => "workspace");
    }

    const workspaceMatch = /^\/workspace\s+(\S*)$/u.exec(line);
    if (workspaceMatch !== null) {
        const subDesc = new Map(WORKSPACE_LIFECYCLE_SUBCOMMANDS.map((s) => [s.value, s.description]));
        const subValues = WORKSPACE_LIFECYCLE_SUBCOMMANDS.map((s) => s.value);
        const workspaces = (snapshot.workspaceNames ?? []).filter((name) => !subDesc.has(name));
        return filterPrefix(
            [...subValues, ...workspaces],
            workspaceMatch[1],
            (v) => subDesc.get(v) ?? "workspace",
            (v) => subDesc.has(v),
        );
    }

    const modelsSortMatch = /^\/models(?:\s+.*)?\s+--sort(?:\s+|=)([-\w]*)$/u.exec(line);
    if (modelsSortMatch !== null) {
        return filterPrefix(MODELS_SORT_VALUES, modelsSortMatch[1], () => "model catalog sort order", () => true);
    }

    const modelsFlagMatch = /^\/models(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (modelsFlagMatch !== null) {
        const descByFlag = new Map(MODELS_LIST_FLAGS.map((f) => [f.value, f.description]));
        return filterPrefix(
            MODELS_LIST_FLAGS.map((f) => f.value),
            modelsFlagMatch[1],
            (v) => descByFlag.get(v) ?? "models option",
            (v) => v !== "--all",
        );
    }

    const modelMatch = /^\/(model|models|child)\s+(\S*)$/u.exec(line);
    if (modelMatch !== null) {
        const verb = modelMatch[1];
        const models = snapshot.models ?? [];
        const candidates = verb === "child" ? ["inherit", ...models.filter((m) => m !== "inherit")] : models;
        return filterPrefix(
            candidates,
            modelMatch[2],
            (v) => (v === "inherit" ? "inherit parent route" : "model"),
            () => verb === "model",
        );
    }

    const modelEffortMatch = /^\/model\s+(\S+)\s+(\S*)$/u.exec(line);
    if (modelEffortMatch !== null) {
        const selector = modelEffortMatch[1];
        const efforts = snapshot.effortsForModel?.(selector) ?? snapshot.efforts ?? [];
        return filterPrefix(efforts, modelEffortMatch[2], () => "reasoning effort");
    }

    const effortMatch = /^\/effort\s+(\S*)$/u.exec(line);
    if (effortMatch !== null) {
        return filterPrefix(snapshot.efforts ?? [], effortMatch[1], () => "reasoning effort");
    }

    const personaMatch = /^\/persona\s+(\S*)$/u.exec(line);
    if (personaMatch !== null) {
        const personas = snapshot.personas ?? ["none"];
        return filterPrefix(
            personas,
            personaMatch[1],
            (v) => (v === "none" ? "clear persona role" : "persona"),
        );
    }

    const modeMatch = /^\/mode\s+(\S*)$/u.exec(line);
    if (modeMatch !== null) {
        return filterPrefix(PROPOSAL_POLICIES, modeMatch[1], () => "proposal review mode");
    }

    const storageMatch = /^\/storage\s+(\S*)$/u.exec(line);
    if (storageMatch !== null) {
        return filterPrefix(
            ["status", "reclaim"],
            storageMatch[1],
            (v) => (v === "reclaim" ? "reclaim disposable caches and vacuum space" : "inspect storage footprint and quota"),
        );
    }

    const themeMatch = /^\/theme\s+(\S*)$/u.exec(line);
    if (surface !== "web" && themeMatch !== null) {
        return filterPrefix(
            ["auto", "dark", "light"],
            themeMatch[1],
            (v) => (
                v === "dark"
                    ? "dark-ground accent palette"
                    : v === "light"
                        ? "light-ground accent palette"
                        : "follow terminal light/dark ground"
            ),
        );
    }

    const awaitServerMatch = /^(await\s+)([a-z0-9_-]*)$/u.exec(line);
    if (awaitServerMatch !== null) {
        const lead = awaitServerMatch[1];
        const typed = awaitServerMatch[2];
        const activeServers = [
            "plurnk",
            ...new Set([
                ...Object.keys(snapshot.mcpTools ?? {}),
                ...(snapshot.familyAliases?.mcp ?? []),
            ].filter((s) => s !== "plurnk")),
        ];
        return filterPrefix(
            activeServers.map((srv) => `${lead}${srv}.`),
            `${lead}${typed}`,
            () => "MCP server expression",
        );
    }

    const dslMatch = /^((?:await\s+)?([a-z][a-z0-9_-]*)\.)([A-Za-z0-9_$-]*)$/u.exec(line);
    if (dslMatch !== null) {
        const opPrefix = dslMatch[1];
        const serverAlias = dslMatch[2];
        const typed = dslMatch[3];
        if (serverAlias === "plurnk") {
            return filterPrefix(
                PLURNK_BUILTIN_TOOLS.map((tool) => `${opPrefix}${tool}`),
                `${opPrefix}${typed}`,
                () => "Plurnk VM expression",
            );
        }
        const serverTools = snapshot.mcpTools?.[serverAlias];
        if (serverTools !== undefined && serverTools.length > 0) {
            return filterPrefix(
                serverTools.map((tool) => `${opPrefix}${tool}`),
                `${opPrefix}${typed}`,
                () => `${serverAlias} MCP tool`,
            );
        }
    }

    const skillMatch = /(?:^|[\s([{,])\$(\S*)$/u.exec(line);
    if (skillMatch !== null) {
        const skills = snapshot.skills ?? [];
        const descByName = new Map(skills.map((s) => [s.name, s.description ?? "skill"]));
        const tokenPrefix = `$${skillMatch[1]}`;
        const hits = skills
            .filter((s) => s.name.toLowerCase().startsWith(skillMatch[1].toLowerCase()))
            .map((s) => ({
                value: `$${s.name}`,
                description: descByName.get(s.name) ?? "skill",
                trailingSpace: true,
            }));
        return { suggestions: hits, prefix: tokenPrefix };
    }

    return { suggestions: [], prefix: line };
};

/**
 * {§client-interactive-commands} Computes the longest shared prefix across completion candidates
 * on Unicode code-point boundaries without splitting surrogate pairs.
 */
export const longestCommonPrefix = (values: readonly string[]): string => {
    if (values.length === 0) return "";
    let shared = Array.from(values[0] ?? "");
    for (let i = 1; i < values.length && shared.length > 0; i += 1) {
        const chars = Array.from(values[i] ?? "");
        const maxLen = Math.min(shared.length, chars.length);
        let matchLen = 0;
        while (matchLen < maxLen && shared[matchLen] === chars[matchLen]) {
            matchLen += 1;
        }
        shared = shared.slice(0, matchLen);
    }
    return shared.join("");
};

export interface ClassifyComposerOptions {
    readonly mcpServers?: ReadonlySet<string> | readonly string[];
}

export type ComposerInputClassification =
    | { readonly kind: "empty" }
    | { readonly kind: "help" }
    | { readonly kind: "review"; readonly text: string }
    | { readonly kind: "literal"; readonly text: string }
    | { readonly kind: "literal-empty" }
    | { readonly kind: "statement"; readonly text: string }
    | { readonly kind: "statement-empty" }
    | { readonly kind: "shell"; readonly command: string }
    | { readonly kind: "shell-empty" }
    | { readonly kind: "shell-turn"; readonly command: string }
    | { readonly kind: "shell-turn-empty" }
    | { readonly kind: "slash"; readonly name: string; readonly argsText: string }
    | { readonly kind: "prompt"; readonly text: string };

export interface ShellTurnExecOutput {
    readonly content?: string;
    readonly stdout?: string;
    readonly stderr?: string;
    readonly exitCode?: number;
    readonly status?: number;
}

/**
 * {§client-composer-sigils} Formats a `!! <command>` execution outcome into a deterministic,
 * fence-collision-safe CommonMark prompt body for `session/prompt` submission.
 */
export const formatShellTurnPrompt = (
    command: string,
    outcome: ShellTurnExecOutput = {},
): string => {
    const cleanCommand = command.trim();
    const exitCode = typeof outcome.exitCode === "number" && Number.isFinite(outcome.exitCode)
        ? outcome.exitCode
        : (typeof outcome.status === "number" && outcome.status >= 400 ? outcome.status : 0);
    const rawOutput = typeof outcome.content === "string" && outcome.content.length > 0
        ? outcome.content
        : [outcome.stdout ?? "", outcome.stderr ?? ""]
              .filter((part) => part.length > 0)
              .join("\n");
    const trimmedOutput = rawOutput.replace(/\r?\n$/u, "");
    const header = `$ ${cleanCommand} (exit ${String(exitCode)})`;
    if (trimmedOutput.length === 0) {
        return `${header}\n(no output)`;
    }
    let fenceLen = 3;
    for (const match of trimmedOutput.matchAll(/`+/gu)) {
        if (match[0].length >= fenceLen) {
            fenceLen = match[0].length + 1;
        }
    }
    const fence = "`".repeat(fenceLen);
    return `${header}\n${fence}\n${trimmedOutput}\n${fence}`;
};

const FENCED_MCP_BLOCK_RE = /^(`{3,}|~{3,})mcp[ \t]*\r?\n([\s\S]*?)(?:\r?\n)?[ \t]*\1[ \t]*$/iu;
const DIRECT_MCP_CALL_RE = /^(?:await\s+)?([a-z][a-z0-9_-]*)\s*(?:\.\s*[A-Za-z_$][A-Za-z0-9_$-]*|\[\s*["'`][^"'`\r\n]+["'`]\s*\])\s*\(/u;

const toMcpServerSet = (
    mcpServers: ReadonlySet<string> | readonly string[] | undefined,
): ReadonlySet<string> => {
    if (mcpServers === undefined) return new Set();
    if ("has" in mcpServers) return mcpServers;
    return new Set(mcpServers);
};

/**
 * {§client-composer-sigils} Recognizes a standalone ```` ```mcp ```` / `~~~mcp` fenced statement block or a
 * direct `[await ]<server>.<tool>(...)` call targeting `plurnk` or an enabled workspace MCP server alias.
 */
export const extractDirectMcpExpression = (
    raw: string,
    options?: ClassifyComposerOptions,
): { readonly kind: "statement"; readonly text: string } | { readonly kind: "statement-empty" } | null => {
    const trimmedStart = raw.trimStart();
    if (trimmedStart === ":" || /^:[ \t\r\n]/u.test(trimmedStart)) {
        return null;
    }
    const trimmed = trimmedStart.trimEnd();
    const fenceMatch = FENCED_MCP_BLOCK_RE.exec(trimmed);
    if (fenceMatch !== null) {
        const fenceChar = fenceMatch[1]?.[0] ?? "`";
        const fenceLen = fenceMatch[1]?.length ?? 3;
        const inner = fenceMatch[2] ?? "";
        const prematureClose = new RegExp(`^[ \\t]*${fenceChar}{${String(fenceLen)},}[ \\t]*$`, "mu");
        if (!prematureClose.test(inner)) {
            const body = inner.trim();
            return body.length === 0 ? { kind: "statement-empty" } : { kind: "statement", text: body };
        }
    }
    const callMatch = DIRECT_MCP_CALL_RE.exec(trimmed);
    if (callMatch !== null) {
        const server = callMatch[1] ?? "";
        const allowed = server === "plurnk" || toMcpServerSet(options?.mcpServers).has(server);
        if (allowed) {
            return { kind: "statement", text: trimmed };
        }
    }
    return null;
};

/**
 * {§client-composer-sigils} Classifies raw interactive composer input into canonical sigil and command forms
 * (`?`, `? <text>`, `: <literal>`, `! <cmd>`, `!! <cmd>`, ```` ```mcp ```` / `[await ]<server>.<tool>(`, `/<cmd>`, or `prompt`).
 */
export const classifyComposerInput = (
    raw: string,
    options?: ClassifyComposerOptions,
): ComposerInputClassification => {
    const trimmedStart = raw.trimStart();
    const trimmed = trimmedStart.trimEnd();
    if (trimmed.length === 0) return { kind: "empty" };
    if (trimmed === ":") return { kind: "literal-empty" };
    if (/^:[ \t\r\n]/u.test(trimmedStart)) {
        const body = trimmedStart.replace(/^:[ \t\r\n]/u, "");
        return body.trim().length === 0 ? { kind: "literal-empty" } : { kind: "literal", text: body };
    }
    if (trimmed === "?") return { kind: "help" };
    if (/^\?\s+/u.test(trimmed)) {
        return { kind: "review", text: trimmed.slice(1).trim() };
    }
    if (trimmed.startsWith("!!")) {
        const command = trimmed.slice(2).trim();
        return command.length === 0 ? { kind: "shell-turn-empty" } : { kind: "shell-turn", command };
    }
    if (trimmed.startsWith("!")) {
        const command = trimmed.slice(1).trim();
        return command.length === 0 ? { kind: "shell-empty" } : { kind: "shell", command };
    }
    const expr = extractDirectMcpExpression(raw, options);
    if (expr !== null) {
        return expr;
    }
    const slashMatch = /^\/([a-zA-Z0-9_:-]+)(?:\s+([\s\S]*))?$/u.exec(trimmed);
    if (slashMatch !== null) {
        return {
            kind: "slash",
            name: slashMatch[1] ?? "",
            argsText: (slashMatch[2] ?? "").trim(),
        };
    }
    return { kind: "prompt", text: raw };
};

export type PromptContentBlock =
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "skill"; readonly name: string };

/**
 * {§client-composer-sigils} Splits composer text on enabled inline `$<skill>` tokens into interleaved
 * ACPv2 `{ type: "text", text }` and `{ type: "skill", name }` prompt blocks, leaving unknown `$tokens` as text.
 */
export const buildPromptBlocks = (
    text: string,
    availableSkills?: ReadonlySet<string>,
): readonly PromptContentBlock[] => {
    if (text.length === 0) return [];
    if (availableSkills === undefined || availableSkills.size === 0 || !text.includes("$")) {
        return [{ type: "text", text }];
    }
    const tokenPattern = /(?<=^|[\s([{,])\$([^\s,;:!?)\]}]+)/gu;
    const blocks: PromptContentBlock[] = [];
    let cursor = 0;

    for (const match of text.matchAll(tokenPattern)) {
        const dollarIndex = match.index ?? 0;
        let candidate = match[1] ?? "";
        while (candidate.length > 0 && !availableSkills.has(candidate) && candidate.endsWith(".")) {
            candidate = candidate.slice(0, -1);
        }
        if (!availableSkills.has(candidate)) {
            continue;
        }
        if (dollarIndex > cursor) {
            blocks.push({ type: "text", text: text.slice(cursor, dollarIndex) });
        }
        blocks.push({ type: "skill", name: candidate });
        cursor = dollarIndex + 1 + candidate.length;
    }

    if (blocks.length === 0) {
        return [{ type: "text", text }];
    }
    if (cursor < text.length) {
        blocks.push({ type: "text", text: text.slice(cursor) });
    }
    return blocks;
};

export interface VersionReportInput {
    readonly clientName: string;
    readonly clientVersion: string;
    readonly daemonName?: string | null;
    readonly daemonVersion?: string | null;
}

export const formatVersionReport = (input: VersionReportInput): string => {
    const daemonName =
        typeof input.daemonName === "string" && input.daemonName.trim().length > 0
            ? input.daemonName.trim()
            : "@plurnk/plurnk-service";
    const daemonVersion =
        typeof input.daemonVersion === "string" && input.daemonVersion.trim().length > 0
            ? input.daemonVersion.trim()
            : "disconnected";
    return `${input.clientName} ${input.clientVersion} · ${daemonName} ${daemonVersion}`;
};

export const EXTENSIONLESS_ROOT_FILENAMES: ReadonlySet<string> = new Set([
    "Makefile",
    "GNUmakefile",
    "makefile",
    "Dockerfile",
    "Containerfile",
    "Justfile",
    "Procfile",
    "Vagrantfile",
    "Gemfile",
    "Rakefile",
    "Brewfile",
    "Earthfile",
    "Tiltfile",
    "Caddyfile",
    "Taskfile",
    "Snakefile",
    "Jenkinsfile",
    "LICENSE",
    "LICENCE",
    "COPYING",
    "NOTICE",
    "PATENTS",
    "README",
    "CHANGELOG",
    "CHANGES",
    "HISTORY",
    "NEWS",
    "CONTRIBUTING",
    "CODEOWNERS",
    "AUTHORS",
    "CONTRIBUTORS",
    "MAINTAINERS",
    "SECURITY",
    "SUPPORT",
    "GOVERNANCE",
    "ARCHITECTURE",
    "BUILD",
    "WORKSPACE",
    "OWNERS",
    "VERSION",
    "MANIFEST",
]);

export interface ExtractOpenPathsOptions {
    readonly fileExists?: (relativePath: string) => boolean;
}

/**
 * {§client-composer-sigils} Extracts safe workspace-relative `@<path>` tokens from prompt text
 * without `..` traversal or email/actor-handle collisions, returning `[]` on folderless workspaces.
 */
export const extractOpenPaths = (
    promptText: string,
    projectRoot?: string | null,
    options?: ExtractOpenPathsOptions,
): string[] => {
    if (projectRoot === null || projectRoot === "") return [];
    if (projectRoot === undefined && options?.fileExists === undefined) return [];
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const match of promptText.matchAll(/(?<=^|[\s([{"'])@([^\s"']+)/gu)) {
        const raw = (match[1] ?? "").replace(/[.,;:!?)\]}]+$/u, "");
        if (raw.length === 0 || raw.startsWith("/") || raw.includes(":") || raw.includes("\\")) continue;
        const segments = raw.split("/");
        if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) continue;
        if (options?.fileExists !== undefined) {
            if (!options.fileExists(raw)) continue;
        } else {
            const hasSubpath = raw.includes("/");
            const isDotfileOrExtended =
                (raw.startsWith(".") && raw.length > 1) || /\.[A-Za-z0-9_-]+$/u.test(raw);
            if (!hasSubpath && !isDotfileOrExtended && !EXTENSIONLESS_ROOT_FILENAMES.has(raw)) {
                continue;
            }
        }
        if (!seen.has(raw)) {
            seen.add(raw);
            paths.push(raw);
        }
    }
    return paths;
};

export interface ParsedCopyCommand {
    readonly mode: "reply" | "code";
    readonly index: number;
}

export interface ExtractedCodeBlock {
    readonly language: string;
    readonly code: string;
}

export interface ExtractedCopyTarget {
    readonly kind: "reply" | "code";
    readonly text: string;
    readonly language?: string;
}

class CopyCommandUsageError extends Error {
    readonly problem: ProblemDetails;

    constructor(detail: string) {
        super(detail);
        this.name = "CopyCommandUsageError";
        this.problem = Problems.create("client", "usage", 400, detail, { retryable: false });
    }
}

/**
 * {§client-interactive-commands} Parses `/copy [code [n]]` arguments (`mode: "reply" | "code"`, 1-based recency `index`).
 */
export const parseCopyArgs = (args: readonly string[]): ParsedCopyCommand => {
    const filtered = args.filter((tok) => tok.length > 0);
    if (filtered.length === 0) {
        return { mode: "reply", index: 1 };
    }
    const head = (filtered[0] ?? "").toLowerCase();
    if (head !== "code" || filtered.length > 2) {
        throw new CopyCommandUsageError("Usage: /copy [code [n]]");
    }
    if (filtered.length === 1) {
        return { mode: "code", index: 1 };
    }
    const rawIdx = filtered[1] ?? "";
    if (!/^[1-9]\d*$/u.test(rawIdx)) {
        throw new CopyCommandUsageError("Usage: /copy [code [n]] (n must be a positive integer)");
    }
    const index = Number.parseInt(rawIdx, 10);
    if (!Number.isSafeInteger(index) || index < 1) {
        throw new CopyCommandUsageError("Usage: /copy [code [n]] (n must be a positive integer)");
    }
    return { mode: "code", index };
};

/**
 * {§client-interactive-commands} Extracts CommonMark fenced code blocks (backtick or tilde fences,
 * honoring nested shorter fences) in document order.
 */
export const extractFencedCodeBlocks = (markdown: string): readonly ExtractedCodeBlock[] => {
    if (markdown.length === 0) return [];
    const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
    const blocks: ExtractedCodeBlock[] = [];
    let openChar: "`" | "~" | null = null;
    let openLen = 0;
    let openLang = "";
    let buf: string[] = [];

    for (const line of lines) {
        if (openChar === null) {
            const m = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)$/u.exec(line);
            if (m !== null) {
                const fence = m[1] ?? "```";
                const info = (m[2] ?? "").trim();
                if (fence[0] === "`" && info.includes("`")) continue;
                openChar = fence[0] === "~" ? "~" : "`";
                openLen = fence.length;
                openLang = info.split(/\s+/u, 1)[0] ?? "";
                buf = [];
            }
        } else {
            const closeRe = new RegExp(`^[ ]{0,3}${openChar}{${String(openLen)},}[ \\t]*$`, "u");
            if (closeRe.test(line)) {
                blocks.push({ language: openLang, code: buf.join("\n") });
                openChar = null;
                openLen = 0;
                openLang = "";
                buf = [];
            } else {
                buf.push(line);
            }
        }
    }

    if (openChar !== null && buf.length > 0) {
        blocks.push({ language: openLang, code: buf.join("\n") });
    }

    return blocks;
};

/**
 * {§client-interactive-commands} Extracts the latest (or `index`-th most recent, 1-based) delivered
 * assistant reply or fenced code block from chronological `replies` (oldest first).
 */
export const extractCopyTarget = (
    replies: readonly string[],
    options?: { readonly mode?: "reply" | "code"; readonly index?: number },
): ExtractedCopyTarget | null => {
    const mode = options?.mode ?? "reply";
    const targetIndex = options?.index ?? 1;
    if (!Number.isSafeInteger(targetIndex) || targetIndex < 1) return null;

    if (mode === "reply") {
        let seen = 0;
        for (let i = replies.length - 1; i >= 0; i -= 1) {
            const candidate = (replies[i] ?? "").replace(/\r?\n$/u, "");
            if (candidate.trim().length === 0) continue;
            seen += 1;
            if (seen === targetIndex) {
                return { kind: "reply", text: candidate };
            }
        }
        return null;
    }

    let seenBlocks = 0;
    for (let i = replies.length - 1; i >= 0; i -= 1) {
        const blocks = extractFencedCodeBlocks(replies[i] ?? "");
        for (let j = blocks.length - 1; j >= 0; j -= 1) {
            const block = blocks[j];
            if (block === undefined) continue;
            seenBlocks += 1;
            if (seenBlocks === targetIndex) {
                return {
                    kind: "code",
                    text: block.code,
                    ...(block.language.length > 0 ? { language: block.language } : {}),
                };
            }
        }
    }
    return null;
};
