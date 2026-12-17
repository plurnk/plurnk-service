// {§mcp-subscriptions} — unified `subscriptions/listen` filter and selection release handles.
import {
    type Client,
    type McpSubscription,
    type SubscriptionFilter,
} from "@modelcontextprotocol/client";
import { addAbortListener } from "node:events";
import { isRecord } from "@plurnk/plurnk-contracts";
import { isDeterministicMcpFailure } from "./attachment.ts";
import { retryDelayMs, type RetryPacing } from "./config.ts";
import { MCP_EVENTS_EXTENSION_ID } from "./protocol.ts";


export interface SubscriptionOptions {
    readonly timeout: number;
    readonly retry: RetryPacing;
    readonly tasks?: boolean;
    readonly resident?: boolean;
    readonly onError?: (error: Error) => void;
}

type CurrentSubscriptionFilter = SubscriptionFilter & {
    readonly taskIds?: string[];
    readonly eventsListChanged?: boolean;
};

const asError = (cause: unknown): Error => cause instanceof Error
    ? cause
    : new Error(String(cause));

const filterFor = (
    client: Client,
    resources: ReadonlyMap<string, number>,
    tasks: ReadonlyMap<string, number>,
    tasksEnabled: boolean,
): CurrentSubscriptionFilter => {
    const capabilities = client.getDiscoverResult()?.capabilities;
    const eventsExt = isRecord(capabilities?.extensions)
        ? capabilities.extensions[MCP_EVENTS_EXTENSION_ID]
        : undefined;
    const eventsListChanged = isRecord(eventsExt) && eventsExt.listChanged === true;
    return {
        ...(capabilities?.tools?.listChanged === true
            ? { toolsListChanged: true }
            : {}),
        ...(capabilities?.prompts?.listChanged === true
            ? { promptsListChanged: true }
            : {}),
        ...(capabilities?.resources?.listChanged === true
            ? { resourcesListChanged: true }
            : {}),
        ...(eventsListChanged ? { eventsListChanged: true } : {}),
        ...(capabilities?.resources?.subscribe === true && resources.size > 0
            ? { resourceSubscriptions: [...resources.keys()].toSorted() }
            : {}),
        ...(tasksEnabled && tasks.size > 0
            ? { taskIds: [...tasks.keys()].toSorted() }
            : {}),
    };
};

const hasSelections = (filter: CurrentSubscriptionFilter): boolean =>
    Object.keys(filter).length > 0;

/** Owns the one current modern subscription filter for a server connection. */
export default class Subscriptions {
    readonly #client: Client;
    readonly #options: SubscriptionOptions;
    readonly #resources = new Map<string, number>();
    readonly #tasks = new Map<string, number>();
    #current: McpSubscription | undefined;
    #work: Promise<void> = Promise.resolve();
    #retryTimer: NodeJS.Timeout | undefined;
    #retryAttempt = 0;
    #listenAbort: AbortController | undefined;
    #closed = false;

    constructor(client: Client, options: SubscriptionOptions) {
        this.#client = client;
        this.#options = options;
        this.#current = client.autoOpenedSubscription;
        if (this.#current === undefined) {
            if (hasSelections(this.#filter())) {
                this.#scheduleRetry();
            } else if (this.#options.resident === true) {
                this.#refresh();
            }
        } else {
            this.#observe(this.#current);
        }
    }

    selectTask(taskId: string): () => void {
        if (this.#closed) throw new Error("MCP subscriptions are closed.");
        if (this.#options.tasks !== true) return () => undefined;
        const count = this.#tasks.get(taskId) ?? 0;
        this.#tasks.set(taskId, count + 1);
        if (count === 0) {
            this.#refresh();
        }
        let released = false;
        return (): void => {
            if (released || this.#closed) return;
            released = true;
            const current = this.#tasks.get(taskId);
            if (current === undefined) return;
            if (current > 1) {
                this.#tasks.set(taskId, current - 1);
                return;
            }
            this.#tasks.delete(taskId);
            this.#refresh();
        };
    }

    #refresh(): void {
        this.#clearRetry();
        void this.#enqueueReplacement().catch((cause: unknown) => this.#report(cause));
    }

    #filter(): CurrentSubscriptionFilter {
        return filterFor(
            this.#client,
            this.#resources,
            this.#tasks,
            this.#options.tasks === true,
        );
    }

    hasResource(uri: string): boolean {
        return this.#resources.has(uri);
    }

    deselectResource(uri: string): boolean {
        if (this.#closed || !this.#resources.delete(uri)) return false;
        this.#refresh();
        return true;
    }

    async selectResource(uri: string, signal?: AbortSignal): Promise<() => void> {
        signal?.throwIfAborted();
        if (this.#closed) throw new Error("MCP subscriptions are closed.");
        if (this.#client.getDiscoverResult()?.capabilities.resources?.subscribe !== true) {
            return () => undefined;
        }
        const count = this.#resources.get(uri) ?? 0;
        this.#resources.set(uri, count + 1);
        let released = false;
        const release = (): void => {
            if (released || this.#closed) return;
            released = true;
            const current = this.#resources.get(uri);
            if (current === undefined) return;
            if (current > 1) {
                this.#resources.set(uri, current - 1);
                return;
            }
            this.#resources.delete(uri);
            this.#refresh();
        };
        if (count > 0) return release;
        this.#clearRetry();
        const pending = this.#enqueueReplacement();
        if (signal === undefined) {
            await pending;
            return release;
        }
        const cancelled = Promise.withResolvers<void>();
        const listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
        try {
            await Promise.race([pending, cancelled.promise]);
            signal.throwIfAborted();
            return release;
        } finally {
            listener[Symbol.dispose]();
        }
    }

    #enqueueReplacement(): Promise<void> {
        const replacement = this.#work.then(() => this.#replace());
        this.#work = replacement.catch(() => undefined);
        return replacement;
    }

    async #replace(): Promise<void> {
        if (this.#closed) return;
        const filter = this.#filter();
        if (!hasSelections(filter) && this.#options.resident !== true) {
            const prior = this.#current;
            this.#current = undefined;
            if (prior !== undefined) await prior.close();
            return;
        }

        const prior = this.#current;
        const controller = new AbortController();
        this.#listenAbort = controller;
        let next: McpSubscription;
        try {
            next = await this.#client.listen(filter, {
                timeout: this.#options.timeout,
                signal: controller.signal,
            });
        } catch (cause) {
            if (!this.#closed && !controller.signal.aborted) {
                this.#report(cause);
                if (!isDeterministicMcpFailure(cause)) {
                    this.#scheduleRetry();
                }
            }
            return;
        } finally {
            if (this.#listenAbort === controller) this.#listenAbort = undefined;
        }

        if (this.#closed) return;
        this.#clearRetry();
        this.#retryAttempt = 0;
        this.#current = next;
        this.#observe(next);
        if (prior !== undefined && prior !== next) {
            try {
                await prior.close();
            } catch (cause) {
                this.#report(cause);
            }
        }
    }

    #observe(subscription: McpSubscription): void {
        void subscription.closed.then((reason) => {
            if (
                this.#closed
                || reason === "local"
                || this.#current !== subscription
            ) return;
            this.#current = undefined;
            this.#scheduleRetry();
        });
    }

    #scheduleRetry(): void {
        if (this.#closed || this.#retryTimer !== undefined) return;
        const delay = retryDelayMs(this.#options.retry, this.#retryAttempt);
        this.#retryAttempt += 1;
        this.#retryTimer = setTimeout(() => {
            this.#retryTimer = undefined;
            void this.#enqueueReplacement().catch((cause: unknown) => {
                if (!this.#closed) this.#report(cause);
            });
        }, delay);
        this.#retryTimer.unref();
    }

    #clearRetry(): void {
        if (this.#retryTimer === undefined) return;
        clearTimeout(this.#retryTimer);
        this.#retryTimer = undefined;
    }

    #report(cause: unknown): void {
        this.#options.onError?.(asError(cause));
    }

    retire(): Promise<void> {
        if (this.#closed) return this.#work;
        this.#closed = true;
        this.#clearRetry();
        this.#listenAbort?.abort(new Error("MCP subscriptions are closed."));
        this.#listenAbort = undefined;
        this.#current = undefined;
        return this.#work;
    }
}
