// {§contract-representations} {§acp-action-binding} {§acp-actor-directory} {§client-actors-command}
// Runtime-neutral workspace actor directory parser and SCIM 2.0 User roster formatter.

import {
    Problems,
    isRecord,
    type ProblemDetails,
} from "@plurnk/plurnk-contracts";

export const ACTORS_USAGE = `usage: /actors [list|set|remove|policy] [options]

subcommands:
  list [--all]                             List active workspace actors and admission policy (--all includes inactive).
  set <id> [options]                       Add or update a workspace actor record (SCIM 2.0 User; merges by default).
    --handle <userName>                    Short actor handle (used in @mentions and message addresses).
    --name <displayName>                   Human-readable display name.
    --email <address>                      Primary email address.
    --photo <url>                          Avatar HTTPS or data:image/* URL.
    --role <role>                          Actor role tag (repeatable).
    --tz <iana>                            IANA timezone (e.g. America/Indiana/Indianapolis).
    --locale <tag>                         BCP 47 locale tag (e.g. en-US).
    --title <title>                        Role or title description.
    --active | --inactive                  Admit actor or deactivate actor across workspace surfaces.
    --json '<scim-user>'                   Raw SCIM 2.0 User JSON payload.
    --replace                              Replace full SCIM 2.0 record instead of merging fields.
  remove <id>                              Remove a persisted workspace actor record.
  policy [open|closed|default]             Inspect or update workspace PLURNK_ACTORS_POLICY.
`;

export const ACTORS_SUBCOMMANDS: readonly { readonly value: string; readonly description: string }[] = Object.freeze([
    { value: "list", description: "List workspace actors and admission policy" },
    { value: "set", description: "Add or update a SCIM 2.0 workspace actor" },
    { value: "remove", description: "Remove a workspace actor" },
    { value: "policy", description: "Inspect or set workspace actor admission policy (open|closed)" },
]);

export const ACTORS_SET_FLAGS: readonly { readonly value: string; readonly description: string }[] = Object.freeze([
    { value: "--handle", description: "Short actor handle (SCIM userName)" },
    { value: "--name", description: "Display name (SCIM displayName)" },
    { value: "--email", description: "Primary email address" },
    { value: "--photo", description: "Avatar URL" },
    { value: "--role", description: "Role label (repeatable)" },
    { value: "--tz", description: "IANA timezone" },
    { value: "--locale", description: "BCP 47 locale" },
    { value: "--title", description: "Actor title" },
    { value: "--active", description: "Mark actor active" },
    { value: "--inactive", description: "Deactivate actor" },
    { value: "--json", description: "SCIM 2.0 User JSON object" },
    { value: "--replace", description: "Replace entire SCIM record instead of merging" },
]);

export const ACTORS_POLICY_VALUES: readonly string[] = Object.freeze(["open", "closed", "default"]);

class ActorsCommandUsageError extends Error {
    readonly problem: ProblemDetails;

    constructor(detail: string, recovery?: string) {
        super(detail);
        this.name = "ActorsCommandUsageError";
        this.problem = Problems.create(
            "client",
            "usage",
            400,
            detail,
            recovery !== undefined ? { recovery, retryable: false } : { retryable: false },
        );
    }
}

export interface ParsedActorsCommand {
    readonly sub: "list" | "set" | "remove" | "policy.get" | "policy.set" | "policy.unset";
    readonly actionName: string;
    readonly params: Record<string, unknown>;
}

export const parseActorsCommand = (args: readonly string[]): ParsedActorsCommand => {
    const filtered = args.filter((tok) => tok.length > 0);
    const head = filtered[0];
    const isImplicitList = head === undefined || head === "--all" || head === "--include-inactive";
    const sub = isImplicitList ? "list" : head.toLowerCase();
    const rest = isImplicitList ? filtered : filtered.slice(1);

    if (sub === "list") {
        let includeInactive = false;
        for (const tok of rest) {
            if (tok === "--all" || tok === "--include-inactive") {
                includeInactive = true;
            } else {
                throw new ActorsCommandUsageError(
                    `Unknown actors list option '${tok}'. Expected --all or --include-inactive.`,
                );
            }
        }
        return {
            sub: "list",
            actionName: "workspace.actors.list",
            params: includeInactive ? { includeInactive: true } : {},
        };
    }

    if (sub === "policy") {
        if (rest.length === 0) {
            return {
                sub: "policy.get",
                actionName: "workspace.actors.list",
                params: {},
            };
        }
        if (rest.length > 1) {
            throw new ActorsCommandUsageError("Usage: /actors policy [open|closed|default]");
        }
        const mode = (rest[0] ?? "").toLowerCase();
        if (mode === "open" || mode === "closed") {
            return {
                sub: "policy.set",
                actionName: "workspace.config.set",
                params: { key: "PLURNK_ACTORS_POLICY", value: mode },
            };
        }
        if (mode === "default" || mode === "auto" || mode === "unset") {
            return {
                sub: "policy.unset",
                actionName: "workspace.config.unset",
                params: { key: "PLURNK_ACTORS_POLICY" },
            };
        }
        throw new ActorsCommandUsageError(
            `Invalid actor policy '${rest[0] ?? ""}'; expected 'open', 'closed', or 'default'.`,
        );
    }

    if (sub === "remove") {
        const id = (rest[0] ?? "").trim();
        if (id.length === 0 || rest.length > 1 || id.startsWith("--")) {
            throw new ActorsCommandUsageError("Usage: /actors remove <id>");
        }
        return {
            sub: "remove",
            actionName: "workspace.actors.remove",
            params: { id },
        };
    }

    if (sub === "set") {
        let handle: string | undefined;
        let displayName: string | undefined;
        let email: string | undefined;
        let photo: string | undefined;
        let timezone: string | undefined;
        let locale: string | undefined;
        let title: string | undefined;
        let active: boolean | undefined;
        let replace = false;
        let rawJson: string | undefined;
        const roles: string[] = [];
        const posArgs: string[] = [];

        const takeValue = (flag: string, next: string | undefined): string => {
            if (next === undefined) {
                throw new ActorsCommandUsageError(`${flag} requires a value.`);
            }
            return next;
        };

        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--handle" || tok === "--username") {
                handle = takeValue(tok, rest[++i]);
            } else if (tok.startsWith("--handle=")) {
                handle = tok.slice("--handle=".length);
            } else if (tok.startsWith("--username=")) {
                handle = tok.slice("--username=".length);
            } else if (tok === "--name" || tok === "--display-name") {
                displayName = takeValue(tok, rest[++i]);
            } else if (tok.startsWith("--name=")) {
                displayName = tok.slice("--name=".length);
            } else if (tok.startsWith("--display-name=")) {
                displayName = tok.slice("--display-name=".length);
            } else if (tok === "--email") {
                email = takeValue(tok, rest[++i]);
            } else if (tok.startsWith("--email=")) {
                email = tok.slice("--email=".length);
            } else if (tok === "--photo") {
                photo = takeValue(tok, rest[++i]);
            } else if (tok.startsWith("--photo=")) {
                photo = tok.slice("--photo=".length);
            } else if (tok === "--role") {
                roles.push(takeValue(tok, rest[++i]));
            } else if (tok.startsWith("--role=")) {
                roles.push(tok.slice("--role=".length));
            } else if (tok === "--tz" || tok === "--timezone") {
                timezone = takeValue(tok, rest[++i]);
            } else if (tok.startsWith("--tz=")) {
                timezone = tok.slice("--tz=".length);
            } else if (tok.startsWith("--timezone=")) {
                timezone = tok.slice("--timezone=".length);
            } else if (tok === "--locale") {
                locale = takeValue(tok, rest[++i]);
            } else if (tok.startsWith("--locale=")) {
                locale = tok.slice("--locale=".length);
            } else if (tok === "--title") {
                title = takeValue(tok, rest[++i]);
            } else if (tok.startsWith("--title=")) {
                title = tok.slice("--title=".length);
            } else if (tok === "--json") {
                rawJson = takeValue(tok, rest[++i]);
            } else if (tok.startsWith("--json=")) {
                rawJson = tok.slice("--json=".length);
            } else if (tok === "--active") {
                if (active === false) {
                    throw new ActorsCommandUsageError("Cannot combine --active and --inactive.");
                }
                active = true;
            } else if (tok === "--inactive") {
                if (active === true) {
                    throw new ActorsCommandUsageError("Cannot combine --active and --inactive.");
                }
                active = false;
            } else if (tok === "--replace") {
                replace = true;
            } else if (tok.startsWith("--")) {
                throw new ActorsCommandUsageError(`Unknown actors set option '${tok}'.`);
            } else {
                posArgs.push(tok);
            }
        }

        let baseActor: Record<string, unknown> = {};
        if (rawJson !== undefined) {
            let parsed: unknown;
            try {
                parsed = JSON.parse(rawJson);
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                throw new ActorsCommandUsageError(`Invalid --json SCIM object: ${msg}`);
            }
            if (!isRecord(parsed)) {
                throw new ActorsCommandUsageError("--json must be a JSON object.");
            }
            baseActor = { ...parsed };
        }

        if (posArgs.length > 1) {
            throw new ActorsCommandUsageError(
                "Unexpected positional arguments for `/actors set`; pass flags such as --handle and --name.",
            );
        }

        const id = (posArgs[0] ?? (typeof baseActor.id === "string" ? baseActor.id : "")).trim();
        if (id.length === 0) {
            throw new ActorsCommandUsageError("Usage: /actors set <id> [--handle <h>] [--name <n>] [options]");
        }

        const actor: Record<string, unknown> = {
            ...baseActor,
            id,
            ...(handle !== undefined ? { userName: handle } : {}),
            ...(displayName !== undefined ? { displayName } : {}),
            ...(email !== undefined
                ? { emails: email.length > 0 ? [{ value: email, primary: true }] : [] }
                : {}),
            ...(photo !== undefined
                ? { photos: photo.length > 0 ? [{ value: photo, type: "photo", primary: true }] : [] }
                : {}),
            ...(roles.length > 0
                ? { roles: roles.filter((r) => r.trim().length > 0).map((value) => ({ value: value.trim() })) }
                : {}),
            ...(timezone !== undefined ? { timezone } : {}),
            ...(locale !== undefined ? { locale } : {}),
            ...(title !== undefined ? { title } : {}),
            ...(active !== undefined ? { active } : {}),
        };

        return {
            sub: "set",
            actionName: "workspace.actors.set",
            params: {
                actor,
                merge: !replace,
            },
        };
    }

    throw new ActorsCommandUsageError(
        `Unknown /actors subcommand '${sub}'. Expected: list, set, remove, or policy.`,
    );
};

export const formatActorRow = (actor: Readonly<Record<string, unknown>>): string => {
    const id = typeof actor.id === "string" ? actor.id : "";
    const userName = typeof actor.userName === "string" && actor.userName.length > 0 ? actor.userName : id;
    const displayName = typeof actor.displayName === "string" && actor.displayName.length > 0 ? actor.displayName : "";
    const state = actor.active === false ? "inactive" : "active";
    const rolesRaw = Array.isArray(actor.roles) ? actor.roles : [];
    const roleValues = rolesRaw
        .map((r) => (typeof r === "string" ? r : isRecord(r) && typeof r.value === "string" ? r.value : ""))
        .filter((r) => r.length > 0);
    const emailsRaw = Array.isArray(actor.emails) ? actor.emails : [];
    const primaryEmailEntry =
        emailsRaw.find((e) => isRecord(e) && e.primary === true && typeof e.value === "string")
        ?? emailsRaw.find((e) => isRecord(e) && typeof e.value === "string");
    const email = isRecord(primaryEmailEntry) && typeof primaryEmailEntry.value === "string"
        ? primaryEmailEntry.value
        : "";
    const tz = typeof actor.timezone === "string" && actor.timezone.length > 0 ? actor.timezone : "";
    const title = typeof actor.title === "string" && actor.title.length > 0 ? actor.title : "";

    const parts = [
        id,
        `@${userName}`,
        state,
        ...(displayName.length > 0 && displayName !== userName ? [displayName] : []),
        ...(title.length > 0 ? [`title=${title}`] : []),
        ...(roleValues.length > 0 ? [`roles=${roleValues.join(",")}`] : []),
        ...(email.length > 0 ? [`email=${email}`] : []),
        ...(tz.length > 0 ? [`tz=${tz}`] : []),
    ];
    return parts.join("  ");
};

export const formatActorsResult = (
    sub: ParsedActorsCommand["sub"],
    params: Readonly<Record<string, unknown>>,
    result: unknown,
): string => {
    if (sub === "policy.set") {
        const val = typeof params.value === "string" ? params.value : "open";
        return `policy: ${val}`;
    }
    if (sub === "policy.unset") {
        return "policy: default";
    }
    if (sub === "policy.get") {
        const policy = isRecord(result) && typeof result.policy === "string" ? result.policy : "open";
        return `policy: ${policy}`;
    }
    if (sub === "remove") {
        const id = isRecord(result) && typeof result.id === "string"
            ? result.id
            : typeof params.id === "string"
              ? params.id
              : "";
        const removed = isRecord(result) && result.removed === false ? "not found" : "removed";
        return `${id}  ${removed}`;
    }
    if (sub === "set") {
        if (isRecord(result) && isRecord(result.actor)) {
            return formatActorRow(result.actor);
        }
        return "Executed /actors set";
    }
    if (!isRecord(result)) {
        return "actors: none";
    }
    const policy = typeof result.policy === "string" ? result.policy : "open";
    const actors = Array.isArray(result.actors) ? result.actors.filter(isRecord) : [];
    if (actors.length === 0) {
        return `policy: ${policy}\nactors: none`;
    }
    return `policy: ${policy}\n${actors.map((a) => formatActorRow(a)).join("\n")}`;
};
