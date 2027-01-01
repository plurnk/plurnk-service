// {§mcp-event-watch} Idempotent passive background SEP-3415 event watcher manager feeding passiveStreams.append.
import { isRecord } from "@plurnk/plurnk-contracts";
import type ServerConnection from "./client.ts";
import type { PassiveStreamSink } from "./McpResources.ts";
import { actionError, assertActionKeys, requiredString, type Attachment } from "./attachment.ts";
import { canonicalQueryJson } from "./moduleHelpers.ts";
export interface BackgroundEventWatcher {
    readonly key: string;
    readonly workspaceId: number;
    readonly server: string;
    readonly event: string;
    readonly queryKey: string;
    readonly target: string;
    readonly connection: ServerConnection;
    readonly abort: AbortController;
}

export interface BackgroundEventWatchersHost {
    readonly isClosed: () => boolean;
    readonly attachments: ReadonlyMap<number, ReadonlyMap<string, Attachment>>;
    readonly passiveStreamSink: () => PassiveStreamSink | undefined;
}

export class BackgroundEventWatchers {
    readonly #watchers = new Map<string, BackgroundEventWatcher>();
    readonly #appendQueues = new Map<string, Promise<void>>();
    readonly #host: BackgroundEventWatchersHost;

    constructor(host: BackgroundEventWatchersHost) {
        this.#host = host;
    }

    clear(): void {
        this.abortMatching(() => true);
        this.#appendQueues.clear();
    }

    abortMatching(predicate: (watcher: BackgroundEventWatcher) => boolean): void {
        const affectedTargets = new Map<string, { readonly workspaceId: number; readonly target: string }>();
        for (const [key, watcher] of [...this.#watchers]) {
            if (!predicate(watcher)) continue;
            this.#watchers.delete(key);
            watcher.abort.abort(new Error("MCP background event watch stopped."));
            affectedTargets.set(`${watcher.workspaceId}\0${watcher.target}`, {
                workspaceId: watcher.workspaceId,
                target: watcher.target,
            });
        }
        const sink = this.#host.passiveStreamSink();
        for (const [targetKey, { workspaceId, target }] of affectedTargets) {
            const stillWatched = [...this.#watchers.values()].some(
                (w) => w.workspaceId === workspaceId && w.target === target,
            );
            if (!stillWatched) {
                this.#appendQueues.delete(targetKey);
                if (sink !== undefined) {
                    void sink.close({ workspaceId, target }).catch(() => undefined);
                }
            }
        }
    }

    async watch(
        workspaceId: number,
        params: Readonly<Record<string, unknown>>,
    ): Promise<{ readonly watching: boolean; readonly target: string }> {
        assertActionKeys(params, ["server", "event", "query", "unwatch"]);
        const server = requiredString(params, "server");
        const event = requiredString(params, "event");
        if (params.query !== undefined && !isRecord(params.query)) {
            throw actionError("parameters-invalid", 400, "'query' must be a JSON object.", {
                field: "query",
                retryable: false,
            });
        }
        if (params.unwatch !== undefined && typeof params.unwatch !== "boolean") {
            throw actionError("parameters-invalid", 400, "'unwatch' must be a boolean.", {
                field: "unwatch",
                retryable: false,
            });
        }
        const target = `${server}:///events/${encodeURIComponent(event)}`;
        if (params.unwatch === true) {
            if (params.query === undefined) {
                this.abortMatching(
                    (w) => w.workspaceId === workspaceId && w.server === server && w.event === event,
                );
            } else {
                const queryKey = canonicalQueryJson(params.query);
                this.abortMatching(
                    (w) =>
                        w.workspaceId === workspaceId
                        && w.server === server
                        && w.event === event
                        && w.queryKey === queryKey,
                );
            }
            return { watching: false, target };
        }
        if (this.#host.isClosed()) return { watching: false, target };
        const attachment = this.#host.attachments.get(workspaceId)?.get(server);
        if (attachment === undefined || attachment.kind !== "active") {
            return { watching: false, target };
        }
        const connection = attachment.connection;
        const queryObj = isRecord(params.query) ? params.query : undefined;
        const queryKey = canonicalQueryJson(queryObj ?? {});
        const key = `${workspaceId}\0${server}\0${event}\0${queryKey}`;
        const existing = this.#watchers.get(key);
        if (existing !== undefined) {
            if (existing.connection === connection && !existing.abort.signal.aborted) {
                return { watching: true, target };
            }
            this.#watchers.delete(key);
            existing.abort.abort(new Error("MCP background event watch replaced."));
        }
        let descriptor = (attachment.executor.catalog.events ?? []).find((ev) => ev.name === event);
        if (descriptor === undefined) {
            descriptor = (await connection.listEvents().catch(() => [])).find((ev) => ev.name === event);
        }
        if (descriptor === undefined || this.#host.isClosed()) {
            return { watching: false, target };
        }
        const raced = this.#watchers.get(key);
        if (raced !== undefined && raced.connection === connection && !raced.abort.signal.aborted) {
            return { watching: true, target };
        }
        const abort = new AbortController();
        const watcher: BackgroundEventWatcher = {
            key,
            workspaceId,
            server,
            event,
            queryKey,
            target,
            connection,
            abort,
        };
        this.#watchers.set(key, watcher);
        const targetQueueKey = `${workspaceId}\0${target}`;
        const eventArgs = queryObj !== undefined && Object.keys(queryObj).length > 0 ? queryObj : undefined;
        void connection.driveEvent({
            descriptor,
            ...(eventArgs === undefined ? {} : { arguments: eventArgs }),
            signal: abort.signal,
            passive: true,
            onEvent: async (occurrence) => {
                if (abort.signal.aborted) return;
                const sink = this.#host.passiveStreamSink();
                if (sink === undefined) return;
                const line = `${JSON.stringify(occurrence)}\n`;
                const prev = this.#appendQueues.get(targetQueueKey) ?? Promise.resolve();
                const next = prev
                    .catch(() => undefined)
                    .then(async () => {
                        if (abort.signal.aborted) return;
                        await sink.append({
                            workspaceId,
                            target,
                            content: line,
                            mimetype: "application/x-ndjson",
                            mode: "append",
                        });
                    });
                this.#appendQueues.set(targetQueueKey, next);
                await next;
            },
            onTerminated: () => {
                if (this.#watchers.get(key) === watcher) {
                    this.abortMatching((w) => w === watcher);
                }
            },
        }).catch(() => {
            if (this.#watchers.get(key) === watcher) {
                this.#watchers.delete(key);
            }
        });
        return { watching: true, target };
    }
}
