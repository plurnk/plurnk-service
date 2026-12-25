// {§contract-representations} {§acp-action-binding} {§client-config-and-entry-commands}
// Runtime-neutral Stage-2 `/config` (`{service,workspace,session}.config.{list,set,unset}`) and
// zero-token `/read` & `/find` (`entry.read`, `entry.find`, `op.exec`) parsers and formatters.

import {
    Problems,
    formatProblemSummary,
    isRecord,
    type ProblemDetails,
} from "@plurnk/plurnk-contracts";

export type Stage2ConfigScope = "session" | "workspace" | "service";

export const CONFIG_SCOPES: readonly Stage2ConfigScope[] = Object.freeze(["session", "workspace", "service"]);

export const CONFIG_SUBCOMMANDS: readonly { readonly value: string; readonly description: string }[] = Object.freeze([
    { value: "list", description: "List configuration overrides (or --all for defaults)" },
    { value: "get", description: "Inspect one configuration key" },
    { value: "set", description: "Persist KEY=VALUE (with optional --secret)" },
    { value: "unset", description: "Remove a persisted configuration override" },
    { value: "--scope", description: "Select session, workspace, or service tier" },
    { value: "--secret", description: "Encrypt value in ServiceSecretStore" },
    { value: "--all", description: "Include default-origin entries in list" },
]);

export const ACP_SESSION_CONFIG_OPTION_IDS: ReadonlySet<string> = new Set([
    "mode",
    "model",
    "thought_level",
    "persona",
    "child",
]);

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const LOG_COORD_RE = /^\d+\/\d+\/\d+(?:\/[^/?#]+)?$/u;
const URI_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/u;

class ClientCommandUsageError extends Error {
    readonly problem: ProblemDetails;

    constructor(detail: string, recovery?: string) {
        super(detail);
        this.name = "ClientCommandUsageError";
        this.problem = Problems.create(
            "client",
            "usage",
            400,
            detail,
            recovery !== undefined ? { recovery, retryable: false } : { retryable: false },
        );
    }
}

export interface ParsedStage2ConfigCommand {
    readonly scope: Stage2ConfigScope;
    readonly sub: "list" | "set" | "unset";
    readonly actionName: string;
    readonly params: Record<string, unknown>;
    readonly query?: string;
    readonly exactKey?: string;
    readonly includeDefaults?: boolean;
}

export const isStage2ConfigInvocation = (args: readonly string[]): boolean => {
    if (args.length === 0) return false;
    for (const tok of args) {
        if (
            tok === "--scope"
            || tok.startsWith("--scope=")
            || tok === "--secret"
            || tok === "--all"
            || tok === "list"
            || tok === "get"
            || tok === "set"
            || tok === "unset"
        ) {
            return true;
        }
    }
    const first = args[0] ?? "";
    if (ACP_SESSION_CONFIG_OPTION_IDS.has(first)) {
        return false;
    }
    const eqIdx = first.indexOf("=");
    const candidateKey = eqIdx > 0 ? first.slice(0, eqIdx) : first;
    return ENV_KEY_RE.test(candidateKey) && /[A-Z_]/u.test(candidateKey);
};

export const parseStage2ConfigCommand = (
    args: readonly string[],
    options?: { readonly defaultScope?: Stage2ConfigScope },
): ParsedStage2ConfigCommand => {
    let scope: Stage2ConfigScope = options?.defaultScope ?? "workspace";
    let secret = false;
    let includeDefaults = false;
    const rest: string[] = [];

    const parseScope = (raw: string): Stage2ConfigScope => {
        if (raw === "session" || raw === "workspace" || raw === "service") {
            return raw;
        }
        throw new ClientCommandUsageError(
            `Invalid config --scope '${raw}'; expected 'session', 'workspace', or 'service'.`,
        );
    };

    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok.length === 0) continue;
        if (tok === "--scope") {
            const next = args[++i];
            if (next === undefined) {
                throw new ClientCommandUsageError("--scope requires 'session', 'workspace', or 'service'.");
            }
            scope = parseScope(next);
        } else if (tok.startsWith("--scope=")) {
            scope = parseScope(tok.slice("--scope=".length));
        } else if (tok === "--secret") {
            secret = true;
        } else if (tok === "--all") {
            includeDefaults = true;
        } else if (tok.startsWith("--")) {
            throw new ClientCommandUsageError(
                `Unknown config option '${tok}'. Expected --scope, --secret, or --all.`,
            );
        } else {
            rest.push(tok);
        }
    }

    const head = rest[0];
    if (head === undefined || head === "list") {
        if (secret) {
            throw new ClientCommandUsageError("--secret is only valid with `config set`.");
        }
        const query = head === "list" ? rest.slice(1).join(" ").trim() : "";
        return {
            scope,
            sub: "list",
            actionName: `${scope}.config.list`,
            params: {},
            ...(query.length > 0 ? { query } : {}),
            includeDefaults,
        };
    }

    if (head === "get") {
        if (secret) {
            throw new ClientCommandUsageError("--secret is only valid with `config set`.");
        }
        const key = (rest[1] ?? "").trim();
        if (key.length === 0 || rest.length > 2) {
            throw new ClientCommandUsageError("Usage: /config [--scope session|workspace|service] get <KEY>");
        }
        return {
            scope,
            sub: "list",
            actionName: `${scope}.config.list`,
            params: {},
            exactKey: key,
            includeDefaults: true,
        };
    }

    if (head === "unset") {
        if (secret) {
            throw new ClientCommandUsageError("--secret is only valid with `config set`.");
        }
        const key = (rest[1] ?? "").trim();
        if (!ENV_KEY_RE.test(key) || rest.length > 2) {
            throw new ClientCommandUsageError("Usage: /config [--scope session|workspace|service] unset <KEY>");
        }
        return {
            scope,
            sub: "unset",
            actionName: `${scope}.config.unset`,
            params: { key },
        };
    }

    const setTokens = head === "set" ? rest.slice(1) : rest;
    const first = setTokens[0] ?? "";
    const eqIdx = first.indexOf("=");

    if (head !== "set" && eqIdx < 0 && setTokens.length === 1 && ENV_KEY_RE.test(first)) {
        if (secret) {
            throw new ClientCommandUsageError("--secret requires a value to set.");
        }
        return {
            scope,
            sub: "list",
            actionName: `${scope}.config.list`,
            params: {},
            exactKey: first,
            includeDefaults: true,
        };
    }

    let key = "";
    let value = "";
    if (eqIdx > 0 && setTokens.length === 1) {
        key = first.slice(0, eqIdx);
        value = first.slice(eqIdx + 1);
    } else if (eqIdx > 0) {
        key = first.slice(0, eqIdx);
        value = [first.slice(eqIdx + 1), ...setTokens.slice(1)].join(" ");
    } else {
        key = first;
        if (setTokens.length < 2) {
            throw new ClientCommandUsageError(
                "Usage: /config [--scope session|workspace|service] set [--secret] <KEY> <VALUE>",
            );
        }
        value = setTokens.slice(1).join(" ");
    }

    if (!ENV_KEY_RE.test(key)) {
        throw new ClientCommandUsageError(`Invalid configuration key '${key}'.`);
    }
    if (secret && scope === "session") {
        throw new ClientCommandUsageError(
            "Session configuration does not store secrets; use `--scope workspace` or `--scope service`.",
        );
    }

    return {
        scope,
        sub: "set",
        actionName: `${scope}.config.set`,
        params: {
            key,
            value,
            ...(secret ? { secret: true } : {}),
        },
    };
};

const formatConfigScalar = (value: string, isSecret: boolean, configured: boolean): string => {
    if (isSecret) {
        return configured || value.length > 0 ? "<secret>" : "<unset>";
    }
    if (value.length === 0) return '""';
    return /\s/u.test(value) ? JSON.stringify(value) : value;
};

export const formatStage2ConfigResult = (
    parsed: ParsedStage2ConfigCommand,
    result: unknown,
): string => {
    if (parsed.sub === "unset") {
        const key = typeof parsed.params.key === "string" ? parsed.params.key : "";
        return `${key}  unset (${parsed.scope})`;
    }
    if (parsed.sub === "set") {
        const key = typeof parsed.params.key === "string" ? parsed.params.key : "";
        const rawVal = typeof parsed.params.value === "string" ? parsed.params.value : "";
        const entry = isRecord(result) && isRecord(result.entry) ? result.entry : null;
        const isSecret = parsed.params.secret === true || entry?.secret === true;
        return `${key} = ${formatConfigScalar(rawVal, isSecret, true)}  (${parsed.scope})`;
    }
    if (!isRecord(result) || !Array.isArray(result.entries)) {
        return `config (${parsed.scope}): unavailable`;
    }
    const entries = result.entries.filter(isRecord);
    const filtered = entries.filter((entry) => {
        const key = typeof entry.key === "string" ? entry.key : "";
        if (key.length === 0) return false;
        if (parsed.exactKey !== undefined) {
            return key === parsed.exactKey;
        }
        if (parsed.query !== undefined && parsed.query.length > 0) {
            return key.toLowerCase().includes(parsed.query.toLowerCase());
        }
        if (parsed.includeDefaults === true) {
            return true;
        }
        const origin = typeof entry.origin === "string" ? entry.origin : "default";
        return origin !== "default";
    });

    if (filtered.length === 0) {
        if (parsed.exactKey !== undefined) {
            return `config (${parsed.scope}): ${parsed.exactKey} is unset`;
        }
        if (parsed.query !== undefined && parsed.query.length > 0) {
            return `config (${parsed.scope}): no keys matching '${parsed.query}'`;
        }
        return `config (${parsed.scope}): no overrides (use --all to include defaults)`;
    }

    const lines = filtered.map((entry) => {
        const key = typeof entry.key === "string" ? entry.key : "";
        const value = typeof entry.value === "string" ? entry.value : "";
        const isSecret = entry.secret === true;
        const configured = entry.configured === true || value.length > 0 || entry.origin !== "default";
        const origin = typeof entry.origin === "string" ? entry.origin : "default";
        const shadows = isRecord(entry.shadows) && typeof entry.shadows.origin === "string"
            ? ` · shadows ${entry.shadows.origin}`
            : "";
        const locked = entry.editable === false ? " · read-only" : "";
        return `${key} = ${formatConfigScalar(value, isSecret, configured)}  [${origin}${shadows}${locked}]`;
    });
    return lines.join("\n");
};

export interface ParsedEntryReadCommand {
    readonly actionName: "entry.read";
    readonly target: string;
    readonly channel?: string;
    readonly offset?: number;
    readonly params: Record<string, unknown>;
}

export const normalizeReadTarget = (
    raw: string,
): { readonly target: string; readonly fragmentChannel?: string } => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
        throw new ClientCommandUsageError("Usage: /read <uri|path|L/T/S> [--channel <name>] [--offset <n>]");
    }
    const hashIdx = trimmed.indexOf("#");
    const base = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim() : "";
    const fragmentChannel = fragment.length > 0 ? fragment : undefined;

    if (LOG_COORD_RE.test(base)) {
        return {
            target: `log:///${base}`,
            ...(fragmentChannel !== undefined ? { fragmentChannel } : {}),
        };
    }
    if (URI_SCHEME_RE.test(base)) {
        return {
            target: base,
            ...(fragmentChannel !== undefined ? { fragmentChannel } : {}),
        };
    }
    return {
        target: `file:///${base.replace(/^\/+/u, "")}`,
        ...(fragmentChannel !== undefined ? { fragmentChannel } : {}),
    };
};

export const parseReadCommand = (args: readonly string[]): ParsedEntryReadCommand => {
    let explicitChannel: string | undefined;
    let offset: number | undefined;
    const posArgs: string[] = [];

    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok.length === 0) continue;
        if (tok === "--channel") {
            const next = args[++i];
            if (next === undefined || next.trim().length === 0) {
                throw new ClientCommandUsageError("--channel requires a channel name (e.g. body, stdout, json).");
            }
            explicitChannel = next.trim();
        } else if (tok.startsWith("--channel=")) {
            explicitChannel = tok.slice("--channel=".length).trim();
        } else if (tok === "--offset") {
            const next = args[++i];
            if (next === undefined || !/^\d+$/u.test(next)) {
                throw new ClientCommandUsageError("--offset requires a non-negative integer.");
            }
            offset = Number.parseInt(next, 10);
        } else if (tok.startsWith("--offset=")) {
            const rawOff = tok.slice("--offset=".length);
            if (!/^\d+$/u.test(rawOff)) {
                throw new ClientCommandUsageError("--offset requires a non-negative integer.");
            }
            offset = Number.parseInt(rawOff, 10);
        } else if (tok.startsWith("--")) {
            throw new ClientCommandUsageError(`Unknown read option '${tok}'. Expected --channel or --offset.`);
        } else {
            posArgs.push(tok);
        }
    }

    if (posArgs.length !== 1) {
        throw new ClientCommandUsageError("Usage: /read <uri|path|L/T/S> [--channel <name>] [--offset <n>]");
    }

    const { target, fragmentChannel } = normalizeReadTarget(posArgs[0] ?? "");
    const channel = explicitChannel ?? fragmentChannel ?? (offset !== undefined ? "body" : undefined);
    return {
        actionName: "entry.read",
        target,
        ...(channel !== undefined ? { channel } : {}),
        ...(offset !== undefined ? { offset } : {}),
        params: {
            target,
            ...(channel !== undefined ? { channel } : {}),
            ...(offset !== undefined ? { offset } : {}),
        },
    };
};

export const formatEntryReadResult = (result: unknown, requestedChannel?: string): string => {
    if (!isRecord(result)) {
        if (typeof result === "string") return result;
        if (typeof result === "number" || typeof result === "boolean") return String(result);
        return "";
    }
    if (isRecord(result.problem)) {
        return formatProblemSummary(result.problem);
    }
    const entry = isRecord(result.entry) ? result.entry : null;
    const channels = isRecord(entry?.channels) ? entry.channels : null;
    if (channels !== null) {
        const pick = (name: string): string | null => {
            const ch = channels[name];
            return isRecord(ch) && typeof ch.content === "string" ? ch.content : null;
        };
        if (requestedChannel !== undefined) {
            const exact = pick(requestedChannel);
            if (exact !== null) return exact;
        }
        const preferred = pick("body") ?? pick("stdout") ?? pick("json") ?? pick("stderr");
        if (preferred !== null) return preferred;
        for (const val of Object.values(channels)) {
            if (isRecord(val) && typeof val.content === "string") {
                return val.content;
            }
        }
    }
    return JSON.stringify(result, null, 2);
};

export interface ParsedEntryFindCommand {
    readonly actionName: "entry.find" | "op.exec";
    readonly path: string;
    readonly pattern?: string;
    readonly limit?: number;
    readonly params: Record<string, unknown>;
}

export const parseFindCommand = (args: readonly string[]): ParsedEntryFindCommand => {
    let explicitPattern: string | undefined;
    let limit: number | undefined;
    const posArgs: string[] = [];

    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok.length === 0) continue;
        if (tok === "--pattern") {
            const next = args[++i];
            if (next === undefined) {
                throw new ClientCommandUsageError("--pattern requires a search pattern.");
            }
            explicitPattern = next;
        } else if (tok.startsWith("--pattern=")) {
            explicitPattern = tok.slice("--pattern=".length);
        } else if (tok === "--limit") {
            const next = args[++i];
            if (next === undefined || !/^\d+$/u.test(next)) {
                throw new ClientCommandUsageError("--limit requires an integer between 1 and 1000.");
            }
            const parsed = Number.parseInt(next, 10);
            if (parsed < 1 || parsed > 1000) {
                throw new ClientCommandUsageError("--limit must be between 1 and 1000.");
            }
            limit = parsed;
        } else if (tok.startsWith("--limit=")) {
            const rawLim = tok.slice("--limit=".length);
            if (!/^\d+$/u.test(rawLim)) {
                throw new ClientCommandUsageError("--limit requires an integer between 1 and 1000.");
            }
            const parsed = Number.parseInt(rawLim, 10);
            if (parsed < 1 || parsed > 1000) {
                throw new ClientCommandUsageError("--limit must be between 1 and 1000.");
            }
            limit = parsed;
        } else if (tok.startsWith("--")) {
            throw new ClientCommandUsageError(`Unknown find option '${tok}'. Expected --pattern or --limit.`);
        } else {
            posArgs.push(tok);
        }
    }

    if (posArgs.length === 0 || posArgs.length > 2) {
        throw new ClientCommandUsageError("Usage: /find <uri-glob|path> [pattern] [--pattern <pat>] [--limit <n>]");
    }
    if (posArgs.length === 2 && explicitPattern !== undefined) {
        throw new ClientCommandUsageError("Specify a search pattern either positionally or via --pattern, not both.");
    }

    const rawPath = (posArgs[0] ?? "").trim();
    if (rawPath.length === 0) {
        throw new ClientCommandUsageError("Usage: /find <uri-glob|path> [pattern] [--pattern <pat>] [--limit <n>]");
    }
    const pattern = explicitPattern ?? posArgs[1];
    const schemeMatch = URI_SCHEME_RE.exec(rawPath);
    const scheme = schemeMatch !== null ? (schemeMatch[1] ?? "").toLowerCase() : null;
    const isVirtualScheme = scheme !== null && scheme !== "file";

    if (isVirtualScheme) {
        return {
            actionName: "entry.find",
            path: rawPath,
            ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
            ...(limit !== undefined ? { limit } : {}),
            params: {
                path: rawPath,
                ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
                ...(limit !== undefined ? { limit } : {}),
            },
        };
    }

    const findArgs: Record<string, unknown> = {
        path: rawPath,
        ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
        ...(limit !== undefined ? { range: `1,${String(limit)}` } : {}),
    };
    return {
        actionName: "op.exec",
        path: rawPath,
        ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
        ...(limit !== undefined ? { limit } : {}),
        params: {
            text: `plurnk.find(${JSON.stringify(findArgs)})`,
        },
    };
};

export const formatEntryFindResult = (result: unknown): string => {
    if (!isRecord(result)) {
        return "find: none";
    }
    if (isRecord(result.problem)) {
        return formatProblemSummary(result.problem);
    }
    if (Array.isArray(result.items)) {
        if (result.items.length === 0) {
            return "find: none";
        }
        const lines = result.items.map((item) => {
            if (!isRecord(item)) return String(item);
            const uri = typeof item.uri === "string" ? item.uri : "";
            const matchCount = typeof item.matchCount === "number" ? `matches=${String(item.matchCount)}` : "";
            const lineCount = typeof item.lines === "number" ? `lines=${String(item.lines)}` : "";
            const channels = Array.isArray(item.channels)
                ? item.channels.filter((c): c is string => typeof c === "string" && c.length > 0)
                : [];
            const channelTag = channels.length > 0 ? `#${channels.join(",#")}` : "";
            const aside = typeof item.aside === "string" && item.aside.length > 0 ? `— ${item.aside}` : "";
            return [uri, channelTag, matchCount, lineCount, aside].filter((p) => p.length > 0).join("  ");
        });
        if (result.truncated === true && typeof result.total === "number") {
            lines.push(`(showing ${String(result.items.length)} of ${String(result.total)})`);
        }
        return lines.join("\n");
    }
    if (Array.isArray(result.results)) {
        const first = result.results[0];
        if (!isRecord(first)) return "find: none";
        if (isRecord(first.problem)) {
            return formatProblemSummary(first.problem);
        }
        if (first.status === 204) {
            return "find: none";
        }
        const rawMatches = Array.isArray(first.results) ? first.results : [];
        if (rawMatches.length === 0) {
            return typeof first.body === "string" && first.body.trim().length > 0 ? first.body.trimEnd() : "find: none";
        }
        const lines: string[] = [];
        for (const entry of rawMatches) {
            if (Array.isArray(entry)) {
                const head = entry[0];
                if (isRecord(head) && typeof head.path === "string") {
                    const mc = typeof head.matchLocationCount === "number" ? `  matches=${String(head.matchLocationCount)}` : "";
                    const lc = typeof head.lines === "number" ? `  lines=${String(head.lines)}` : "";
                    lines.push(`${head.path}${mc}${lc}`);
                }
            } else if (isRecord(entry) && typeof entry.path === "string") {
                const loc = typeof entry.line === "number" ? `:${String(entry.line)}` : "";
                const snippet = typeof entry.text === "string" ? `  ${entry.text.trim()}` : "";
                lines.push(`${entry.path}${loc}${snippet}`);
            } else if (typeof entry === "string") {
                lines.push(entry);
            }
        }
        return lines.length > 0 ? lines.join("\n") : "find: none";
    }
    return "find: none";
};
