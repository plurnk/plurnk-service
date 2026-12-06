// {§provider-request-accounting} {§application-session-observation}
// Daemon and workspace token usage, monetary spend, daily window series, and per-route model breakdown.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SqlRiteSync } from "@possumtech/sqlrite";
import {
    Validator,
    isSafeInteger,
    type DailyUsageBucket,
    type ModelUsageBucket,
    type ProviderUsage,
    type ServiceUsageStatus,
    type UsageRollup,
    type UsageWorkspaceScope,
} from "@plurnk/plurnk-contracts";
import { ConfigurationError, Knob } from "@plurnk/plurnk-meta";
import { aggregateProviderAccounting, type ProviderRequestAccounting } from "@plurnk/plurnk-providers";
import type { Db } from "../core/Db.ts";
import { providerRequestFromStorageRow, type ProviderRequestStorageRow } from "../core/provider-accounting.ts";
import { daemonFailure } from "./daemon-results.ts";

const USAGE_WINDOW_MAX_DAYS = 366;

export interface UsageSettledRequestRow extends ProviderRequestStorageRow {
    readonly request_id: number;
    readonly loop_id: number;
    readonly session_id: number;
    readonly completed_at: string;
}

export interface UsageUserPromptLoopRow {
    readonly loop_id: number;
    readonly session_id: number;
    readonly started_at: string;
}

export interface ComputeServiceUsageArgs {
    readonly workspace?: UsageWorkspaceScope;
    readonly windowDays: number;
    readonly timeZone: string;
    readonly now?: Date;
    readonly settledRequests: readonly UsageSettledRequestRow[];
    readonly promptLoops: readonly UsageUserPromptLoopRow[];
}

export const defaultUsageWindowDays = (env: NodeJS.ProcessEnv = process.env): number => {
    const days = Knob.integer("PLURNK_SERVICE_USAGE_DAYS", 1, env);
    if (days > USAGE_WINDOW_MAX_DAYS) {
        throw new ConfigurationError(
            "PLURNK_SERVICE_USAGE_DAYS",
            `PLURNK_SERVICE_USAGE_DAYS must be between 1 and ${USAGE_WINDOW_MAX_DAYS}, got ${days}`,
        );
    }
    return days;
};

export const validateUsageConfiguration = (env: NodeJS.ProcessEnv = process.env): void => {
    defaultUsageWindowDays(env);
};

export const resolveUsageWindowDays = (
    rawDays: number | undefined,
    env: NodeJS.ProcessEnv = process.env,
): number => {
    if (rawDays === undefined) return defaultUsageWindowDays(env);
    if (!isSafeInteger(rawDays) || rawDays < 1 || rawDays > USAGE_WINDOW_MAX_DAYS) {
        throw daemonFailure(
            "daemon:input",
            "usage-days-invalid",
            400,
            `service.usage.status days must be an integer between 1 and ${USAGE_WINDOW_MAX_DAYS}; got ${String(rawDays)}.`,
            { field: "days", retryable: false },
        );
    }
    return rawDays;
};

export const resolveUsageTimeZone = (rawTimeZone?: string): {
    readonly timeZone: string;
    readonly formatter: Intl.DateTimeFormat;
} => {
    const candidate = rawTimeZone === undefined || rawTimeZone.trim().length === 0
        ? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")
        : rawTimeZone.trim();
    try {
        const formatter = new Intl.DateTimeFormat("en-CA", {
            timeZone: candidate,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
        });
        return { timeZone: candidate, formatter };
    } catch {
        throw daemonFailure(
            "daemon:input",
            "timezone-invalid",
            400,
            `Unknown IANA time zone ${JSON.stringify(candidate)}.`,
            { field: "timeZone", timeZone: candidate, retryable: false },
        );
    }
};

const formatDateInZone = (formatter: Intl.DateTimeFormat, timestampMs: number): string => {
    const parts = formatter.formatToParts(new Date(timestampMs));
    let year = "";
    let month = "";
    let day = "";
    for (const part of parts) {
        if (part.type === "year") year = part.value;
        else if (part.type === "month") month = part.value;
        else if (part.type === "day") day = part.value;
    }
    return `${year}-${month}-${day}`;
};

const buildCalendarDateWindow = (throughDate: string, windowDays: number): string[] => {
    const [yearStr, monthStr, dayStr] = throughDate.split("-");
    const year = Number.parseInt(yearStr, 10);
    const month = Number.parseInt(monthStr, 10);
    const day = Number.parseInt(dayStr, 10);
    const dates: string[] = [];
    for (let offset = windowDays - 1; offset >= 0; offset -= 1) {
        const dt = new Date(Date.UTC(year, month - 1, day - offset));
        const y = String(dt.getUTCFullYear()).padStart(4, "0");
        const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
        const d = String(dt.getUTCDate()).padStart(2, "0");
        dates.push(`${y}-${m}-${d}`);
    }
    return dates;
};

const summarizeAccounting = (requests: readonly ProviderRequestAccounting[]) => {
    const aggregated = aggregateProviderAccounting(requests);
    return {
        usage: aggregated.usage,
        knownUsage: aggregated.knownUsage,
        costUsd: aggregated.costUsd,
        knownCostUsd: aggregated.knownCostUsd,
    };
};

export const computeServiceUsageStatus = (args: ComputeServiceUsageArgs): ServiceUsageStatus => {
    const { formatter, timeZone } = resolveUsageTimeZone(args.timeZone);
    const now = args.now ?? new Date();
    const measuredAt = now.toISOString();
    const through = formatDateInZone(formatter, now.getTime());
    const windowDates = buildCalendarDateWindow(through, args.windowDays);
    const from = windowDates[0];

    const promptLoopIds = new Set<number>();
    const lifetimeSessions = new Set<number>();
    const lifetimeActiveDays = new Set<string>();
    const windowSessions = new Set<number>();
    const windowActiveDays = new Set<string>();

    interface DayAccumulator {
        requests: ProviderRequestAccounting[];
        prompts: number;
        sessions: Set<number>;
    }
    const dayMap = new Map<string, DayAccumulator>();
    for (const date of windowDates) {
        dayMap.set(date, { requests: [], prompts: 0, sessions: new Set<number>() });
    }

    let lifetimePrompts = 0;
    let windowPrompts = 0;
    for (const prompt of args.promptLoops) {
        promptLoopIds.add(prompt.loop_id);
        lifetimePrompts += 1;
        lifetimeSessions.add(prompt.session_id);
        const parsedMs = Date.parse(prompt.started_at);
        const date = Number.isNaN(parsedMs) ? through : formatDateInZone(formatter, parsedMs);
        lifetimeActiveDays.add(date);
        const dayAcc = dayMap.get(date);
        if (dayAcc !== undefined) {
            windowPrompts += 1;
            windowSessions.add(prompt.session_id);
            windowActiveDays.add(date);
            dayAcc.prompts += 1;
            dayAcc.sessions.add(prompt.session_id);
        }
    }

    interface ModelAccumulator {
        readonly provider: string;
        readonly model: string;
        readonly requests: ProviderRequestAccounting[];
        readonly todayRequests: ProviderRequestAccounting[];
        readonly promptLoops: Set<number>;
    }
    const modelMap = new Map<string, ModelAccumulator>();

    const lifetimeRequests: ProviderRequestAccounting[] = [];
    const windowRequests: ProviderRequestAccounting[] = [];

    for (const row of args.settledRequests) {
        const accounting = providerRequestFromStorageRow(row);
        lifetimeRequests.push(accounting);
        lifetimeSessions.add(row.session_id);

        const parsedMs = Date.parse(row.completed_at);
        const date = Number.isNaN(parsedMs) ? through : formatDateInZone(formatter, parsedMs);
        lifetimeActiveDays.add(date);

        const dayAcc = dayMap.get(date);
        if (dayAcc !== undefined) {
            windowRequests.push(accounting);
            windowSessions.add(row.session_id);
            windowActiveDays.add(date);
            dayAcc.requests.push(accounting);
            dayAcc.sessions.add(row.session_id);

            const modelKey = `${row.provider}\u0000${row.model}`;
            let modelAcc = modelMap.get(modelKey);
            if (modelAcc === undefined) {
                modelAcc = {
                    provider: row.provider,
                    model: row.model,
                    requests: [],
                    todayRequests: [],
                    promptLoops: new Set<number>(),
                };
                modelMap.set(modelKey, modelAcc);
            }
            modelAcc.requests.push(accounting);
            if (date === through) {
                modelAcc.todayRequests.push(accounting);
            }
            if (promptLoopIds.has(row.loop_id)) {
                modelAcc.promptLoops.add(row.loop_id);
            }
        }
    }

    const lifetimeSummary = summarizeAccounting(lifetimeRequests);
    const lifetime: UsageRollup = {
        requests: lifetimeRequests.length,
        prompts: lifetimePrompts,
        sessions: lifetimeSessions.size,
        activeDays: lifetimeActiveDays.size,
        ...lifetimeSummary,
    };

    const windowSummary = summarizeAccounting(windowRequests);
    const window: UsageRollup = {
        requests: windowRequests.length,
        prompts: windowPrompts,
        sessions: windowSessions.size,
        activeDays: windowActiveDays.size,
        ...windowSummary,
    };

    const days: DailyUsageBucket[] = windowDates.map((date) => {
        const acc = dayMap.get(date)!;
        return {
            date,
            requests: acc.requests.length,
            prompts: acc.prompts,
            sessions: acc.sessions.size,
            ...summarizeAccounting(acc.requests),
        };
    });

    const models: ModelUsageBucket[] = [...modelMap.values()]
        .map((acc) => {
            const summary = summarizeAccounting(acc.requests);
            const todayTokens = acc.todayRequests.length === 0
                ? 0
                : (summarizeAccounting(acc.todayRequests).knownUsage?.totalTokens ?? null);
            return {
                provider: acc.provider,
                model: acc.model,
                requests: acc.requests.length,
                prompts: acc.promptLoops.size,
                todayTokens,
                ...summary,
            };
        })
        .toSorted((a, b) => {
            const aTokens = a.knownUsage?.totalTokens ?? -1;
            const bTokens = b.knownUsage?.totalTokens ?? -1;
            if (aTokens !== bTokens) return bTokens - aTokens;
            if (a.requests !== b.requests) return b.requests - a.requests;
            const providerCmp = a.provider.localeCompare(b.provider);
            if (providerCmp !== 0) return providerCmp;
            return a.model.localeCompare(b.model);
        });

    return Validator.assertServiceUsageStatus({
        ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
        windowDays: args.windowDays,
        timeZone,
        from,
        through,
        measuredAt,
        lifetime,
        window,
        days,
        models,
    });
};

export const readDaemonUsageStatus = async (
    db: Db,
    args?: {
        readonly workspaceId?: number;
        readonly days?: number;
        readonly timeZone?: string;
        readonly now?: Date;
    },
    env: NodeJS.ProcessEnv = process.env,
): Promise<ServiceUsageStatus> => {
    const windowDays = resolveUsageWindowDays(args?.days, env);
    const { timeZone } = resolveUsageTimeZone(args?.timeZone);
    let workspace: UsageWorkspaceScope | undefined;
    if (args?.workspaceId !== undefined) {
        const row = await db.usage_workspace_by_id.get<{ id: number; name: string }>({
            workspace_id: args.workspaceId,
        });
        if (row === undefined) {
            throw daemonFailure(
                "daemon:workspace",
                "workspace-not-found",
                404,
                `Workspace ${args.workspaceId} does not exist.`,
                { workspaceId: args.workspaceId },
            );
        }
        workspace = { id: row.id, name: row.name };
    }
    const [settledRequests, promptLoops] = await Promise.all([
        db.usage_settled_provider_requests.all<UsageSettledRequestRow>({
            workspace_id: workspace?.id ?? null,
        }),
        db.usage_user_prompt_loops.all<UsageUserPromptLoopRow>({
            workspace_id: workspace?.id ?? null,
        }),
    ]);
    return computeServiceUsageStatus({
        ...(workspace === undefined ? {} : { workspace }),
        windowDays,
        timeZone,
        ...(args?.now === undefined ? {} : { now: args.now }),
        settledRequests,
        promptLoops,
    });
};

const supportedSchemaRange = (projectRoot: string): { readonly min: number; readonly max: number } => {
    const entries = readdirSync(resolve(projectRoot, "migrations"));
    let min = Number.POSITIVE_INFINITY;
    let max = 0;
    for (const entry of entries) {
        const match = /^0*(\d+)_/u.exec(entry);
        if (match !== null) {
            const parsed = Number.parseInt(match[1], 10);
            if (Number.isSafeInteger(parsed)) {
                if (parsed < min) min = parsed;
                if (parsed > max) max = parsed;
            }
        }
    }
    if (!Number.isFinite(min) || max < min) {
        throw new Error(`no valid schema migrations found in ${resolve(projectRoot, "migrations")}`);
    }
    return { min, max };
};

export const readOfflineUsageStatus = async (args: {
    readonly dbPath: string;
    readonly codeDir: string;
    readonly projectRoot: string;
    readonly workspace?: string;
    readonly days?: number;
    readonly timeZone?: string;
    readonly now?: Date;
    readonly env?: NodeJS.ProcessEnv;
}): Promise<ServiceUsageStatus> => {
    const env = args.env ?? process.env;
    const windowDays = resolveUsageWindowDays(args.days, env);
    const { timeZone } = resolveUsageTimeZone(args.timeZone);
    const resolvedDbPath = resolve(args.dbPath);

    const resolveEmpty = (): ServiceUsageStatus => {
        if (args.workspace !== undefined && args.workspace.trim().length > 0) {
            throw new Error(`workspace ${JSON.stringify(args.workspace.trim())} does not exist`);
        }
        return computeServiceUsageStatus({
            windowDays,
            timeZone,
            ...(args.now === undefined ? {} : { now: args.now }),
            settledRequests: [],
            promptLoops: [],
        });
    };

    if (!existsSync(resolvedDbPath)) {
        return resolveEmpty();
    }

    const schemaRange = supportedSchemaRange(args.projectRoot);
    const schemaSqlDir = resolve(args.codeDir, "server", "usage-schema");
    const usageSqlDir = resolve(args.codeDir, "server", "usage");
    let scratchDir: string | null = null;
    let effectiveDbPath = resolvedDbPath;
    let schemaReader: SqlRiteSync | null = null;
    let reader: SqlRiteSync | null = null;
    try {
        try {
            schemaReader = new SqlRiteSync({
                path: effectiveDbPath,
                readOnly: true,
                dir: [schemaSqlDir],
            });
        } catch (openErr) {
            const msg = openErr instanceof Error ? openErr.message : String(openErr);
            if (!/CANTOPEN|READONLY/iu.test(msg)) throw openErr;
            const { Share } = await import("@plurnk/plurnk-digest");
            scratchDir = mkdtempSync(join(tmpdir(), "plurnk-usage-"));
            effectiveDbPath = join(scratchDir, "plurnk.db");
            Share.snapshot(resolvedDbPath, effectiveDbPath);
            schemaReader = new SqlRiteSync({
                path: effectiveDbPath,
                readOnly: true,
                dir: [schemaSqlDir],
            });
        }

        const schemaInfo = schemaReader.usage_schema_info.get<{ user_version: number; has_tables: number }>();
        schemaReader.close();
        schemaReader = null;

        const userVersion = schemaInfo?.user_version ?? 0;
        const hasTables = Boolean(schemaInfo?.has_tables);
        if (!hasTables && userVersion === 0) {
            return resolveEmpty();
        }
        if (userVersion < schemaRange.min) {
            throw new Error(
                `database schema (version ${userVersion}) precedes the 8.0.0 support floor (schema version ${schemaRange.min}) ({§db-migrations})`,
            );
        }
        if (userVersion > schemaRange.max) {
            throw new Error(
                `database schema (version ${userVersion}) is newer than this plurnk-service build (schema version ${schemaRange.max}) ({§db-migrations})`,
            );
        }

        reader = new SqlRiteSync({
            path: effectiveDbPath,
            readOnly: true,
            dir: [usageSqlDir],
        });

        let workspace: UsageWorkspaceScope | undefined;
        if (args.workspace !== undefined && args.workspace.trim().length > 0) {
            const trimmed = args.workspace.trim();
            const byName = reader.usage_workspace_by_name.get<{ id: number; name: string }>({ name: trimmed });
            const byId = byName === undefined && /^[1-9]\d*$/u.test(trimmed)
                ? reader.usage_workspace_by_id.get<{ id: number; name: string }>({
                    workspace_id: Number.parseInt(trimmed, 10),
                })
                : undefined;
            const resolved = byName ?? byId;
            if (resolved === undefined) {
                throw new Error(`workspace ${JSON.stringify(trimmed)} does not exist`);
            }
            workspace = { id: resolved.id, name: resolved.name };
        }

        const settledRequests = reader.usage_settled_provider_requests.all<UsageSettledRequestRow>({
            workspace_id: workspace?.id ?? null,
        });
        const promptLoops = reader.usage_user_prompt_loops.all<UsageUserPromptLoopRow>({
            workspace_id: workspace?.id ?? null,
        });

        return computeServiceUsageStatus({
            ...(workspace === undefined ? {} : { workspace }),
            windowDays,
            timeZone,
            ...(args.now === undefined ? {} : { now: args.now }),
            settledRequests,
            promptLoops,
        });
    } finally {
        schemaReader?.close();
        reader?.close();
        if (scratchDir !== null) {
            rmSync(scratchDir, { recursive: true, force: true });
        }
    }
};

const formatTokenSummary = (usage: ProviderUsage | null, knownUsage: ProviderUsage | null): string => {
    if (usage !== null && usage.totalTokens !== undefined) {
        const inPart = usage.inputTokens !== undefined ? `in=${usage.inputTokens}` : null;
        const outPart = usage.outputTokens !== undefined ? `out=${usage.outputTokens}` : null;
        const detail = [inPart, outPart].filter((p): p is string => p !== null).join(" ");
        return detail.length > 0 ? `${usage.totalTokens} (${detail})` : String(usage.totalTokens);
    }
    if (knownUsage !== null && knownUsage.totalTokens !== undefined) {
        return `${knownUsage.totalTokens}+ (partial)`;
    }
    return "unknown";
};

const formatUsdSummary = (costUsd: string | null, knownCostUsd: string | null): string => {
    if (costUsd !== null) return `$${costUsd}`;
    if (knownCostUsd !== null) return `$${knownCostUsd}+ (partial)`;
    return "unknown";
};

export const formatServiceUsageReport = (status: ServiceUsageStatus): string => {
    const scopeLabel = status.workspace === undefined
        ? "daemon"
        : `workspace ${status.workspace.name} (#${status.workspace.id})`;
    const lines = [
        `usage: ${scopeLabel} (${status.from}..${status.through}, ${status.windowDays}d, ${status.timeZone})`,
        `window:   requests=${status.window.requests} prompts=${status.window.prompts} sessions=${status.window.sessions} activeDays=${status.window.activeDays} tokens=${formatTokenSummary(status.window.usage, status.window.knownUsage)} cost=${formatUsdSummary(status.window.costUsd, status.window.knownCostUsd)}`,
        `lifetime: requests=${status.lifetime.requests} prompts=${status.lifetime.prompts} sessions=${status.lifetime.sessions} activeDays=${status.lifetime.activeDays} tokens=${formatTokenSummary(status.lifetime.usage, status.lifetime.knownUsage)} cost=${formatUsdSummary(status.lifetime.costUsd, status.lifetime.knownCostUsd)}`,
    ];
    if (status.models.length === 0) {
        lines.push("models: none");
    } else {
        lines.push("models:");
        for (const m of status.models) {
            const todayText = m.todayTokens === null ? "unknown" : String(m.todayTokens);
            lines.push(
                `  ${m.provider}/${m.model}  requests=${m.requests} prompts=${m.prompts} todayTokens=${todayText} tokens=${formatTokenSummary(m.usage, m.knownUsage)} cost=${formatUsdSummary(m.costUsd, m.knownCostUsd)}`,
            );
        }
    }
    const activeDays = status.days.filter((d) => d.requests > 0 || d.prompts > 0);
    if (activeDays.length === 0) {
        lines.push("daily: none");
    } else {
        lines.push("daily:");
        for (const d of activeDays) {
            lines.push(
                `  ${d.date}  requests=${d.requests} prompts=${d.prompts} sessions=${d.sessions} tokens=${formatTokenSummary(d.usage, d.knownUsage)} cost=${formatUsdSummary(d.costUsd, d.knownCostUsd)}`,
            );
        }
    }
    return lines.join("\n");
};
