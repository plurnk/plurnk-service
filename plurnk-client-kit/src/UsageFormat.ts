// {§client-interactive-commands} {§client-diagnostics}
// Browser/Node-neutral `/usage` (`service.usage.status`) flag parser and accounting report formatter.
import { Problems, isRecord, type ProblemDetails } from "@plurnk/plurnk-contracts";

export const USAGE_FLAGS: readonly { readonly value: string; readonly description: string }[] = Object.freeze([
    { value: "--days", description: "Rolling accounting window in days (1..366)" },
    { value: "--tz", description: "IANA time zone for daily buckets (e.g. America/New_York)" },
    { value: "--workspace", description: "Scope usage report to one workspace name" },
]);

export interface ParsedUsageArgs {
    readonly workspace?: string;
    readonly days?: number;
    readonly timeZone?: string;
}

class UsageCommandError extends Error {
    readonly problem: ProblemDetails;

    constructor(title: string, detail: string) {
        super(detail);
        this.name = "UsageCommandError";
        this.problem = Problems.create("client", "usage", 400, detail, { retryable: false }, { title });
    }
}

const requireFlagValue = (flag: string, value: string | undefined): string => {
    if (value === undefined || value.trim().length === 0) {
        throw new UsageCommandError("Missing option value", `${flag} requires a value.`);
    }
    return value.trim();
};

const validateIanaTimeZone = (raw: string): string => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
        throw new UsageCommandError("Invalid --tz value", "--tz requires a non-empty IANA time zone.");
    }
    try {
        Intl.DateTimeFormat(undefined, { timeZone: trimmed });
    } catch {
        throw new UsageCommandError(
            "Invalid --tz value",
            `Invalid IANA time zone '${trimmed}'. Example: UTC or America/New_York.`,
        );
    }
    return trimmed;
};

/**
 * {§client-interactive-commands} Parses `/usage` and `plurnk usage` flags (`--days <1..366>`, `--tz <iana>`,
 * `--workspace <name>`) uniformly across CLI, Term, and Web.
 */
export const parseUsageArgs = (args: readonly string[]): ParsedUsageArgs => {
    let workspace: string | undefined;
    let days: number | undefined;
    let timeZone: string | undefined;

    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok.length === 0) continue;
        if (tok === "--days") {
            const raw = requireFlagValue("--days", args[++i]);
            if (!/^\d+$/u.test(raw)) {
                throw new UsageCommandError("Invalid --days value", "--days must be an integer between 1 and 366.");
            }
            const parsed = Number.parseInt(raw, 10);
            if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 366) {
                throw new UsageCommandError("Invalid --days value", "--days must be an integer between 1 and 366.");
            }
            days = parsed;
        } else if (tok.startsWith("--days=")) {
            const raw = tok.slice("--days=".length).trim();
            if (!/^\d+$/u.test(raw)) {
                throw new UsageCommandError("Invalid --days value", "--days must be an integer between 1 and 366.");
            }
            const parsed = Number.parseInt(raw, 10);
            if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 366) {
                throw new UsageCommandError("Invalid --days value", "--days must be an integer between 1 and 366.");
            }
            days = parsed;
        } else if (tok === "--tz" || tok === "--timezone") {
            timeZone = validateIanaTimeZone(requireFlagValue(tok, args[++i]));
        } else if (tok.startsWith("--tz=")) {
            timeZone = validateIanaTimeZone(tok.slice("--tz=".length));
        } else if (tok.startsWith("--timezone=")) {
            timeZone = validateIanaTimeZone(tok.slice("--timezone=".length));
        } else if (tok === "--workspace") {
            workspace = requireFlagValue("--workspace", args[++i]);
        } else if (tok.startsWith("--workspace=")) {
            workspace = requireFlagValue("--workspace", tok.slice("--workspace=".length));
        } else {
            throw new UsageCommandError(
                "Invalid usage arguments",
                `Unexpected usage argument '${tok}'. Expected --days <1..366>, --tz <iana>, or --workspace <name>.`,
            );
        }
    }

    return {
        ...(workspace !== undefined ? { workspace } : {}),
        ...(days !== undefined ? { days } : {}),
        ...(timeZone !== undefined ? { timeZone } : {}),
    };
};

export const formatUsageTokens = (usage: unknown, knownUsage?: unknown): string => {
    const u = isRecord(usage) ? usage : null;
    const k = isRecord(knownUsage) ? knownUsage : null;
    if (u !== null && typeof u.totalTokens === "number") {
        const inTok = typeof u.inputTokens === "number" ? `↓${String(u.inputTokens)}` : null;
        const outTok = typeof u.outputTokens === "number" ? `↑${String(u.outputTokens)}` : null;
        const breakdown = [inTok, outTok].filter((x): x is string => x !== null).join(" ");
        return breakdown.length > 0 ? `${String(u.totalTokens)} (${breakdown})` : String(u.totalTokens);
    }
    if (k !== null && typeof k.totalTokens === "number") {
        return `${String(k.totalTokens)}+ ?`;
    }
    return "?";
};

export const formatUsageCost = (costUsd: unknown, knownCostUsd?: unknown): string => {
    if (typeof costUsd === "string") return `$${costUsd}`;
    if (typeof knownCostUsd === "string") return `$${knownCostUsd}+ ?`;
    return "$?";
};

const countStr = (value: unknown): string =>
    typeof value === "number" && Number.isFinite(value) ? String(value) : "0";

const textStr = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * {§client-diagnostics} Formats a `service.usage.status` response into a structured multi-line report
 * shared by `plurnk usage`, Term `/usage`, and Web `/usage`.
 */
export const formatUsageStatusReport = (raw: unknown): string => {
    if (!isRecord(raw)) return JSON.stringify(raw);
    const ws = isRecord(raw.workspace) ? raw.workspace : null;
    const scope = ws !== null && typeof ws.name === "string" ? `workspace ${ws.name}` : "daemon";
    const from = textStr(raw.from);
    const through = textStr(raw.through);
    const windowDays = typeof raw.windowDays === "number" ? raw.windowDays : 0;
    const tz = typeof raw.timeZone === "string" ? raw.timeZone : "UTC";
    const w = isRecord(raw.window) ? raw.window : {};
    const l = isRecord(raw.lifetime) ? raw.lifetime : {};

    const lines = [
        `Usage: ${scope} (${from}..${through}, ${String(windowDays)}d, ${tz})`,
        `  Window:   ${countStr(w.requests)} requests · ${countStr(w.prompts)} prompts · ${countStr(w.sessions)} sessions · ${countStr(w.activeDays)} active days · ${formatUsageTokens(w.usage, w.knownUsage)} tokens · ${formatUsageCost(w.costUsd, w.knownCostUsd)}`,
        `  Lifetime: ${countStr(l.requests)} requests · ${countStr(l.prompts)} prompts · ${countStr(l.sessions)} sessions · ${countStr(l.activeDays)} active days · ${formatUsageTokens(l.usage, l.knownUsage)} tokens · ${formatUsageCost(l.costUsd, l.knownCostUsd)}`,
    ];

    const models = Array.isArray(raw.models) ? raw.models : [];
    if (models.length === 0) {
        lines.push("  Models: none");
    } else {
        lines.push("  Models:");
        for (const item of models) {
            if (!isRecord(item)) continue;
            const route = `${textStr(item.provider)}/${textStr(item.model)}`;
            const today = typeof item.todayTokens === "number" ? String(item.todayTokens) : "?";
            lines.push(
                `    ${route}  ${countStr(item.requests)} requests · ${countStr(item.prompts)} prompts · today ${today} · ${formatUsageTokens(item.usage, item.knownUsage)} tokens · ${formatUsageCost(item.costUsd, item.knownCostUsd)}`,
            );
        }
    }

    const days = Array.isArray(raw.days) ? raw.days : [];
    const activeDays = days.filter(
        (item): item is Record<string, unknown> =>
            isRecord(item) && (Number(item.requests ?? 0) > 0 || Number(item.prompts ?? 0) > 0),
    );
    if (activeDays.length === 0) {
        lines.push("  Daily: none");
    } else {
        lines.push("  Daily:");
        for (const d of activeDays) {
            lines.push(
                `    ${textStr(d.date)}  ${countStr(d.requests)} requests · ${countStr(d.prompts)} prompts · ${countStr(d.sessions)} sessions · ${formatUsageTokens(d.usage, d.knownUsage)} tokens · ${formatUsageCost(d.costUsd, d.knownCostUsd)}`,
            );
        }
    }

    return lines.join("\n");
};
