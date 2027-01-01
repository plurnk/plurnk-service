// {§schedule-triggers}
// Durable `on` URI event trigger matching, MCP event watch reconciliation, NDJSON stream offset tracking,
// and min-interval coalescing for event-triggered schedule rules (#1900).
import {
    MAX_TIMER_MS,
    isRecord,
    type ScheduleChangedNotification,
} from "@plurnk/plurnk-contracts";
import { extractTriggerEvents } from "../definition.ts";
import {
    type CoalescedTrigger,
    type DeliveryPort,
    type McpEventWatchSpec,
    type ModuleActionInvoker,
    type ParsedEventTrigger,
    type ScheduleLedgerEntry,
    type ScheduledRule,
    type SchedulerTimers,
    type TriggerEventContext,
} from "./types.ts";
import {
    boundedPreview,
    hasExecutionPayload,
    key,
    matchesGlobSafe,
    parseEventTrigger,
} from "./ledger.ts";

export interface ScheduleTriggerHost {
    readonly clock: () => number;
    readonly timers: SchedulerTimers;
    readonly isClosing: () => boolean;
    readonly invokeAction: () => ModuleActionInvoker | null;
    readonly port: () => DeliveryPort | null;
    readonly rulesForWorkspace: (workspaceId: number) => ReadonlyMap<string, ScheduledRule> | undefined;
    readonly ledgerEntry: (workspaceId: number, alias: string) => ScheduleLedgerEntry | undefined;
    readonly minIntervalMs: () => number;
    readonly isAliasInFlight: (workspaceId: number, alias: string) => boolean;
    readonly trackPending: (work: Promise<void>) => void;
    readonly report: (message: string, cause: unknown) => void;
    readonly fireEventTrigger: (workspaceId: number, alias: string, context: TriggerEventContext) => void;
}

export class ScheduleTriggerHub {
    readonly #host: ScheduleTriggerHost;
    readonly #coalescedTriggers = new Map<string, CoalescedTrigger>();
    readonly #mcpWatches = new Map<number, Map<string, McpEventWatchSpec>>();
    readonly #streamOffsets = new Map<string, number>();

    constructor(host: ScheduleTriggerHost) {
        this.#host = host;
    }

    hasCoalesced(entryKey: string): boolean {
        return this.#coalescedTriggers.has(entryKey);
    }

    hasMcpWatches(): boolean {
        for (const ws of this.#mcpWatches.values()) {
            if (ws.size > 0) return true;
        }
        return false;
    }

    coalescedDueMs(): number[] {
        const out: number[] = [];
        for (const c of this.#coalescedTriggers.values()) out.push(c.dueMs);
        return out;
    }

    coalescedCount(): number {
        return this.#coalescedTriggers.size;
    }

    nextCoalescedWakeMs(): number | null {
        let earliest: number | null = null;
        for (const coalesced of this.#coalescedTriggers.values()) {
            if (earliest === null || coalesced.dueMs < earliest) {
                earliest = coalesced.dueMs;
            }
        }
        return earliest;
    }

    cancelAlias(workspaceId: number, alias: string): void {
        const entryKey = key(workspaceId, alias);
        const coalesced = this.#coalescedTriggers.get(entryKey);
        if (coalesced !== undefined) {
            if (coalesced.handle !== null) this.#host.timers.clear(coalesced.handle);
            this.#coalescedTriggers.delete(entryKey);
        }
    }

    cancelWorkspace(workspaceId: number): void {
        const prefix = `${workspaceId}:`;
        for (const [entryKey, coalesced] of [...this.#coalescedTriggers.entries()]) {
            if (entryKey.startsWith(prefix)) {
                if (coalesced.handle !== null) this.#host.timers.clear(coalesced.handle);
                this.#coalescedTriggers.delete(entryKey);
            }
        }
        for (const offsetKey of [...this.#streamOffsets.keys()]) {
            if (offsetKey.startsWith(prefix)) {
                this.#streamOffsets.delete(offsetKey);
            }
        }
    }

    async unwatchAll(): Promise<void> {
        const invoker = this.#host.invokeAction();
        if (invoker === null || this.#mcpWatches.size === 0) return;
        const unwatches: Promise<unknown>[] = [];
        for (const [workspaceId, watches] of this.#mcpWatches) {
            for (const spec of watches.values()) {
                unwatches.push(
                    invoker(
                        "workspace.mcp.events.watch",
                        {
                            server: spec.server,
                            event: spec.event,
                            ...(Object.keys(spec.query).length > 0 ? { query: spec.query } : {}),
                            unwatch: true,
                        },
                        { scope: "workspace", workspaceId },
                    ).catch(() => undefined),
                );
            }
        }
        await Promise.allSettled(unwatches);
    }

    close(): void {
        for (const coalesced of this.#coalescedTriggers.values()) {
            if (coalesced.handle !== null) this.#host.timers.clear(coalesced.handle);
        }
        this.#coalescedTriggers.clear();
        this.#mcpWatches.clear();
        this.#streamOffsets.clear();
    }

    // {§schedule-triggers} — re-arm MCP event watches when `xyz.plurnk.functionality.changed` fires for `family === "mcp"`.
    rearmMcpWatches(workspaceId: number | null): void {
        const invoker = this.#host.invokeAction();
        if (this.#host.isClosing() || invoker === null) return;
        const work = (async () => {
            for (const [wsId, watches] of this.#mcpWatches) {
                if (workspaceId !== null && wsId !== workspaceId) continue;
                for (const spec of watches.values()) {
                    await invoker(
                        "workspace.mcp.events.watch",
                        {
                            server: spec.server,
                            event: spec.event,
                            ...(Object.keys(spec.query).length > 0 ? { query: spec.query } : {}),
                        },
                        { scope: "workspace", workspaceId: wsId },
                    ).catch(() => undefined);
                }
            }
        })();
        this.#host.trackPending(work);
    }

    reconcileMcpWatches(workspaceId: number, rules: ReadonlyMap<string, ScheduledRule>): void {
        const desired = new Map<string, McpEventWatchSpec>();
        for (const rule of rules.values()) {
            for (const raw of extractTriggerEvents(rule.definition.on)) {
                const parsed = parseEventTrigger(raw);
                if (parsed?.kind !== "mcp-event") continue;
                const sortedQuery = Object.fromEntries(
                    Object.entries(parsed.query).toSorted(([a], [b]) => a.localeCompare(b)),
                );
                const watchKey = JSON.stringify([parsed.server, parsed.event, sortedQuery]);
                if (!desired.has(watchKey)) {
                    desired.set(watchKey, {
                        server: parsed.server,
                        event: parsed.event,
                        query: sortedQuery,
                        canonicalTarget: parsed.canonicalTarget,
                    });
                }
            }
        }
        const previous = this.#mcpWatches.get(workspaceId) ?? new Map<string, McpEventWatchSpec>();
        if (desired.size === 0) {
            this.#mcpWatches.delete(workspaceId);
        } else {
            this.#mcpWatches.set(workspaceId, desired);
        }
        if (this.#host.invokeAction() === null) return;
        const toUnwatch: McpEventWatchSpec[] = [];
        for (const [watchKey, spec] of previous) {
            if (!desired.has(watchKey)) toUnwatch.push(spec);
        }
        const toWatch: McpEventWatchSpec[] = [];
        for (const [watchKey, spec] of desired) {
            if (!previous.has(watchKey)) toWatch.push(spec);
        }
        if (toUnwatch.length === 0 && toWatch.length === 0) return;

        // Run outside `sync()` so `invokeModuleAction` never contends with the coordinator's exclusive workspace gate.
        const work = (async () => {
            await Promise.resolve();
            if (this.#host.isClosing()) return;
            const invoker = this.#host.invokeAction();
            if (invoker === null) return;
            for (const spec of toUnwatch) {
                await invoker(
                    "workspace.mcp.events.watch",
                    {
                        server: spec.server,
                        event: spec.event,
                        ...(Object.keys(spec.query).length > 0 ? { query: spec.query } : {}),
                        unwatch: true,
                    },
                    { scope: "workspace", workspaceId },
                ).catch(() => undefined);
            }
            for (const spec of toWatch) {
                if (this.#host.isClosing()) return;
                await invoker(
                    "workspace.mcp.events.watch",
                    {
                        server: spec.server,
                        event: spec.event,
                        ...(Object.keys(spec.query).length > 0 ? { query: spec.query } : {}),
                    },
                    { scope: "workspace", workspaceId },
                ).catch(() => undefined);
            }
        })();
        this.#host.trackPending(work);
    }

    // {§schedule-triggers} — match `xyz.plurnk.workspace.file-changed` against relative file glob triggers.
    onWorkspaceFileChanged(workspaceId: number, paths: readonly string[], changeEvent = "write"): void {
        if (this.#host.isClosing() || paths.length === 0) return;
        const wsRules = this.#host.rulesForWorkspace(workspaceId);
        if (wsRules === undefined || wsRules.size === 0) return;
        const normalizedPaths = paths.map((p) => p.replace(/^\.\/+/u, ""));
        for (const [alias, rule] of wsRules) {
            if (!hasExecutionPayload(rule.definition)) continue;
            for (const raw of extractTriggerEvents(rule.definition.on)) {
                const parsed = parseEventTrigger(raw);
                if (parsed?.kind !== "file") continue;
                const matchedPath = normalizedPaths.find((candidate) => matchesGlobSafe(candidate, parsed.glob));
                if (matchedPath !== undefined) {
                    this.scheduleEventTrigger(workspaceId, alias, {
                        triggerUri: parsed.raw,
                        summary: `file=${matchedPath} event=${changeEvent}`,
                        causalChain: new Set([alias]),
                    });
                    break;
                }
            }
        }
    }

    // {§schedule-triggers} — match `xyz.plurnk.workspace.entry-changed` against `workspace:///<glob>` triggers.
    onWorkspaceEntryChanged(workspaceId: number, target: string, changeEvent = "write"): void {
        if (this.#host.isClosing() || !target.startsWith("workspace:///")) return;
        const wsRules = this.#host.rulesForWorkspace(workspaceId);
        if (wsRules === undefined || wsRules.size === 0) return;
        const entryPath = target.slice("workspace:///".length).split(/[?#]/u, 1)[0] ?? "";
        if (entryPath.length === 0) return;
        for (const [alias, rule] of wsRules) {
            if (!hasExecutionPayload(rule.definition)) continue;
            for (const raw of extractTriggerEvents(rule.definition.on)) {
                const parsed = parseEventTrigger(raw);
                if (parsed?.kind !== "workspace-entry") continue;
                if (matchesGlobSafe(entryPath, parsed.glob)) {
                    this.scheduleEventTrigger(workspaceId, alias, {
                        triggerUri: parsed.raw,
                        summary: `target=${target} event=${changeEvent}`,
                        causalChain: new Set([alias]),
                    });
                    break;
                }
            }
        }
    }

    // {§schedule-triggers} — match `xyz.plurnk.schedule.changed` (`event === "status"`) against `schedule:///rules/<glob>#<state>`.
    matchScheduleStatusTriggers(
        workspaceId: number,
        payload: Pick<ScheduleChangedNotification, "alias" | "event" | "status" | "occurrence">,
        parentChain: ReadonlySet<string>,
    ): void {
        if (this.#host.isClosing() || payload.event !== "status") return;
        const wsRules = this.#host.rulesForWorkspace(workspaceId);
        if (wsRules === undefined || wsRules.size === 0) return;
        for (const [alias, rule] of wsRules) {
            if (alias === payload.alias) continue;
            if (parentChain.has(alias)) continue;
            if (!hasExecutionPayload(rule.definition)) continue;
            for (const raw of extractTriggerEvents(rule.definition.on)) {
                const parsed = parseEventTrigger(raw);
                if (parsed?.kind !== "schedule-status") continue;
                if (parsed.state !== payload.status) continue;
                if (matchesGlobSafe(payload.alias, parsed.aliasGlob)) {
                    const nextChain = new Set(parentChain);
                    nextChain.add(payload.alias);
                    nextChain.add(alias);
                    this.scheduleEventTrigger(workspaceId, alias, {
                        triggerUri: parsed.raw,
                        summary: `schedule=${payload.alias} status=${payload.status}${payload.occurrence ? ` occurrence=${payload.occurrence}` : ""}`,
                        causalChain: nextChain,
                    });
                    break;
                }
            }
        }
    }

    // {§schedule-triggers} — match `<server>:///events/<topic>[?k=v]` passive NDJSON appends on `stream/event`.
    onRuntimeStreamEvent(
        workspaceId: number,
        params: {
            readonly target: string;
            readonly channel: string;
            readonly sessionId?: number;
            readonly contentLength?: number;
            readonly content?: string;
        },
    ): void {
        if (this.#host.isClosing()) return;
        const wsRules = this.#host.rulesForWorkspace(workspaceId);
        if (wsRules === undefined || wsRules.size === 0) return;

        // Fast pre-check: only read the passive stream when at least one schedule watches `params.target`.
        const matchingCandidates: Array<{
            readonly alias: string;
            readonly trigger: Extract<ParsedEventTrigger, { readonly kind: "mcp-event" }>;
        }> = [];
        for (const [alias, rule] of wsRules) {
            if (!hasExecutionPayload(rule.definition)) continue;
            for (const raw of extractTriggerEvents(rule.definition.on)) {
                const parsed = parseEventTrigger(raw);
                if (parsed?.kind !== "mcp-event") continue;
                if (params.target === parsed.canonicalTarget || params.target === parsed.rawTarget) {
                    matchingCandidates.push({ alias, trigger: parsed });
                }
            }
        }
        if (matchingCandidates.length === 0) return;

        const work = (async () => {
            const offsetKey = `${workspaceId}:${params.target}:${params.channel}`;
            let chunk = "";
            const port = this.#host.port();
            if (port?.readEntry !== undefined) {
                let prevOffset = this.#streamOffsets.get(offsetKey) ?? 0;
                if (params.contentLength !== undefined && params.contentLength < prevOffset) {
                    prevOffset = 0;
                }
                const res = await port.readEntry({
                    workspaceId,
                    ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
                    target: params.target,
                    channel: params.channel,
                    offset: prevOffset,
                });
                if (res.status === 200 && res.entry !== null) {
                    const ch = res.entry.channels[params.channel] ?? Object.values(res.entry.channels)[0];
                    if (ch !== undefined) {
                        if (ch.contentOffset === prevOffset) {
                            chunk = ch.content;
                        } else if ((ch.contentOffset ?? 0) < prevOffset) {
                            chunk = Array.from(ch.content).slice(prevOffset - (ch.contentOffset ?? 0)).join("");
                        } else {
                            chunk = ch.content;
                        }
                        this.#streamOffsets.set(offsetKey, ch.contentLength);
                    }
                }
            } else if (params.content !== undefined) {
                chunk = params.content;
            }

            if (chunk.trim().length === 0) return;
            const payloads: Record<string, unknown>[] = [];
            for (const rawLine of chunk.split(/\r?\n/u)) {
                const trimmed = rawLine.trim();
                if (trimmed.length === 0) continue;
                try {
                    const parsedLine: unknown = JSON.parse(trimmed);
                    if (isRecord(parsedLine)) payloads.push(parsedLine);
                } catch {
                    // Ignore malformed non-JSON line on stream.
                }
            }
            if (payloads.length === 0) return;

            const triggeredAliases = new Set<string>();
            for (const { alias, trigger } of matchingCandidates) {
                if (triggeredAliases.has(alias)) continue;
                const queryEntries = Object.entries(trigger.query);
                const matchedPayload = payloads.findLast((payload) =>
                    queryEntries.every(([k, expectedVal]) => {
                        const direct = payload[k];
                        const nested = isRecord(payload.data) ? payload.data[k] : undefined;
                        const actual = direct !== undefined ? direct : nested;
                        return (typeof actual === "string" || typeof actual === "number" || typeof actual === "boolean")
                            && String(actual) === expectedVal;
                    }),
                );
                if (matchedPayload !== undefined) {
                    triggeredAliases.add(alias);
                    const preview = boundedPreview(JSON.stringify(matchedPayload)) ?? "{}";
                    this.scheduleEventTrigger(workspaceId, alias, {
                        triggerUri: trigger.raw,
                        summary: `target=${params.target} payload=${preview}`,
                        causalChain: new Set([alias]),
                    });
                }
            }
        })().catch((cause: unknown) => {
            this.#host.report(`MCP event trigger read failed for '${params.target}' in workspace ${workspaceId}`, cause);
        });
        this.#host.trackPending(work);
    }

    scheduleEventTrigger(workspaceId: number, alias: string, context: TriggerEventContext): void {
        if (this.#host.isClosing()) return;
        const entryKey = key(workspaceId, alias);
        const now = this.#host.clock();
        const minIntervalMs = this.#host.minIntervalMs();
        const lastFiredAt = this.#host.ledgerEntry(workspaceId, alias)?.lastFiredAt ?? null;
        const nextAllowedAt = minIntervalMs > 0 && lastFiredAt !== null ? lastFiredAt + minIntervalMs : now;
        const inFlight = this.#host.isAliasInFlight(workspaceId, alias);

        if (now < nextAllowedAt || (inFlight && minIntervalMs > 0)) {
            const existing = this.#coalescedTriggers.get(entryKey);
            if (existing !== undefined) {
                existing.context = context;
                return;
            }
            const dueMs = Math.max(nextAllowedAt, now + (inFlight ? minIntervalMs : 0));
            const coalesced: CoalescedTrigger = {
                workspaceId,
                alias,
                dueMs,
                handle: null,
                context,
            };
            this.#coalescedTriggers.set(entryKey, coalesced);
            coalesced.handle = this.#host.timers.set(
                () => {
                    const current = this.#coalescedTriggers.get(entryKey);
                    if (current !== coalesced) return;
                    this.#coalescedTriggers.delete(entryKey);
                    this.#host.fireEventTrigger(workspaceId, alias, coalesced.context);
                },
                Math.max(0, Math.min(dueMs - now, MAX_TIMER_MS)),
            );
            return;
        }

        if (inFlight) {
            // 409 already-running recursion/concurrency rail: coalesce/skip overlapping event delivery.
            return;
        }
        this.#host.fireEventTrigger(workspaceId, alias, context);
    }

    clearCoalescedForAlias(workspaceId: number, alias: string): void {
        const entryKey = key(workspaceId, alias);
        const coalesced = this.#coalescedTriggers.get(entryKey);
        if (coalesced !== undefined) {
            if (coalesced.handle !== null) this.#host.timers.clear(coalesced.handle);
            this.#coalescedTriggers.delete(entryKey);
        }
    }

    clearCoalescedForWorkspace(workspaceId: number, activeAliases?: ReadonlySet<string>): void {
        for (const [cKey, coalesced] of [...this.#coalescedTriggers]) {
            if (coalesced.workspaceId !== workspaceId) continue;
            if (activeAliases !== undefined && activeAliases.has(coalesced.alias)) continue;
            if (coalesced.handle !== null) this.#host.timers.clear(coalesced.handle);
            this.#coalescedTriggers.delete(cKey);
        }
    }
}
