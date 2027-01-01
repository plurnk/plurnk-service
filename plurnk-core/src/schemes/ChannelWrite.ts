// Channel-write helpers for streaming schemes. SPEC {§channels} (channel state),
// {§subscriptions} (subscription registry), {§notifications} (stream/event notification).
//
// Schemes import these and call them as their connection lifecycle progresses; the
// engine has no stream/transaction abstraction ({§stream}).
// Helpers update entry_channels (content / state) and subscriptions, and emit
// stream/event notifications scoped to the entry's workspace via an optional
// callback the daemon wires in.

import type { Db } from "../sql/Db.ts";
import ChannelSegments from "./ChannelSegments.ts";
import { Results, type ChannelProducerResult, type ChannelState, type SchemeResult } from "@plurnk/plurnk-schemes";
import type { Notice, MessageResource, Effort, ExteriorActorInput, JsonSchema } from "@plurnk/plurnk-contracts";
import { renderAddress } from "../sql/plurnk-uri.ts";

// Render metadata, never a read gate — {§channels}.
export type { ChannelState } from "@plurnk/plurnk-schemes";

// Causal log coordinates are explicit fields, independent of resource identity.
// Executors provide them when the stream originated in an admitted turn. {§notifications},
// {§notifications}
export interface StreamCoordinate {
    loop_seq: number;
    turn_seq: number;
    sequence: number;
}

export interface StreamEventPayload {
    entryId: number;
    sessionId: number;                // initiating actor; not resource ownership
    target: string;                // canonical entry URI — {§notifications}
    channel: string;
    state: ChannelState;
    contentLength: number;
    loop_seq?: number;             // causal log coordinate, when supplied
    turn_seq?: number;
    sequence?: number;
    mimetype?: string;             // current stored type — {§channels}
    passive?: boolean;             // internal flag: ambient stream update that does not reset quiescence idleSince
}

export type StreamEventNotify = (workspaceId: number, event: StreamEventPayload) => void;

// {§session-causal-admission}: subscription closure announces a durable
// outcome. The scheduler may resume eligible unfinished loops, never create a
// task from the stream's summary or resurrect a terminal loop.
export interface WakeSessionPayload {
    workspaceId: number;
    sessionId: number;                // lifecycle session to wake
    entryId: number;
    target: string;                // canonical entry URI — {§notifications}
    subscriptionId: number;
    result: SchemeResult;           // exact universal terminal result
    scheme: string;                // the scheme that owned the subscription
    summary: string;               // the owning scheme's display line ({§notifications})
    loop_seq?: number;             // causal log coordinate, when supplied
    turn_seq?: number;
    sequence?: number;
}

export type WakeSessionNotify = (payload: WakeSessionPayload) => void;

// {§loop-completion} The operation that sent a message, by the row it writes: its turn and its sequence there.
export interface MessageOpener {
    readonly turnId: number;
    readonly sequence: number;
}

// Start/deliver-to a sister session — the session:// op family's loop-start primitive
// (spawn/fork/irc; SPEC {§machine-processes}, {§actor-boundary} voice
// door). The daemon wires this to Daemon.inject: an active sister incorporates the
// prompt into its next turn; an idle sister enqueues a fresh loop and a drain
// claims it. spawn/fork create/branch the session first, then call this to start
// it; irc calls it on an existing sister. Returns the delivery action + the
// loop the prompt landed on. The daemon supplies provider + system prompt; the
// caller (a scheme handler) carries neither.
export interface SpawnGenerationOverride {
    readonly model?: string;
    readonly explicitEffort?: Effort;
    readonly personaEffort?: Effort;
}

export type InjectSessionNotify = (args: {
    workspaceId: number;
    sessionId: number;
    // {§session-causal-admission}: one identity supplies both liveness and attribution.
    sourceLoopId: number;
    prompt: string;
    attachments?: readonly MessageResource[];
    // A model's WORK/FORK inherit the source loop's spawn model; every other delivery, a session a person
    // starts included, runs the recipient's own.
    spawn?: true;
    // Set when the caller just minted or forked `sessionId` so `xyz.plurnk.session.created` precedes the loop's first events.
    created?: true;
    // Optional model/effort overrides from WORK/FORK or persona defaults on session creation.
    spawnOverride?: SpawnGenerationOverride;
    // {§loop-completion} — the session's own operation that sends the message; absent when a person acts.
    opener?: MessageOpener;
    // Optional exterior actor attribution for client/runtime SEND to session://<name> ({§send}, {§message-arrival}).
    actor?: ExteriorActorInput;
    reply?: boolean;
    wake?: boolean;
    outputSchema?: JsonSchema;
}) => Promise<{ action: "injected_next_turn" | "enqueued_new_loop" | "published_passive"; loopId: number; message: string }>;

// Abort a session's in-flight work by id — the session:// op family's KILL primitive
// (terminate). The daemon wires this to Daemon.cancelDrain: aborts the session's
// signal, so its active loop closes at 499 and any background streams tear down.
// Sync; returns whether there was work. KILL routes through Dispatcher.#handleKill
// (not a scheme handler), so this is an Engine field, never a ctx capability.
export type CancelSessionNotify = (sessionId: number, reason: string) => Promise<void>;

interface NoticePayload {
    sessionId: number | null;
    loopId: number;
    notice: Notice;
}

export type NoticeNotify = (workspaceId: number, payload: NoticePayload) => void;

interface ChannelMetaRow {
    workspace_id: number;
    scheme: string;
    authority: string;
    pathname: string;
    state: ChannelState;
    mimetype: string;
    contentLength: number;
}

interface SubscriptionChannelMetaRow extends ChannelMetaRow {
    entryId: number;
    sessionId: number;
    channel: string;
}

export default class ChannelWrite {
    static #channelMeta(db: Db) { return db.channel_meta; }
    static #appendStmt(db: Db) { return db.append_to_channel; }
    static #stateStmt(db: Db) { return db.set_channel_state; }
    static #mimetypeStmt(db: Db) { return db.set_channel_mimetype; }
    static #openSubStmt(db: Db) { return db.open_subscription; }
    static #closeSubStmt(db: Db) { return db.close_subscription; }
    static #publishedChannelMetaStmt(db: Db) { return db.subscription_published_channel_meta; }
    static #findActiveStmt(db: Db) { return db.find_active_subscription; }
    static #openSubsForSessionStmt(db: Db) { return db.find_open_subscriptions_for_session; }
    static #execTerminalStmt(db: Db) { return db.find_exec_close_status; }

    static #targetUri(scheme: string, authority: string, pathname: string): string {
        return renderAddress({ scheme, authority, pathname });
    }

    // A stream chunk accumulates into the channel's content ({§stream})
    // and fires a stream/event ({§stream}); the log carries the
    // stream's lifecycle, never per-chunk rows ({§stream}).
    static async appendToChannel(
        db: Db,
        { entryId, producerSessionId, channel, chunk, notify, coordinate, mimetype }: { entryId: number; producerSessionId: number; channel: string; chunk: string; notify?: StreamEventNotify; coordinate?: StreamCoordinate; mimetype?: string },
    ): Promise<void> {
        const segmented = await ChannelSegments.append(db, { entryId, channel, chunk });
        if (segmented === null) return;
        if (segmented === "unsegmented") {
            const result = await ChannelWrite.#appendStmt(db).all({ chunk, entry_id: entryId, channel });
            if (result.length === 0) return;
        }
        // A dynamic scheme may supply the body's per-call type; persist it only
        // when it changes. {§channels}
        if (mimetype !== undefined) await ChannelWrite.#mimetypeStmt(db).run({ mimetype, entry_id: entryId, channel });
        if (notify === undefined) return;
        const meta = await ChannelWrite.#channelMeta(db).get<ChannelMetaRow>({ entry_id: entryId, channel });
        if (meta === undefined) return;
        notify(meta.workspace_id, { entryId, sessionId: producerSessionId, target: ChannelWrite.#targetUri(meta.scheme, meta.authority, meta.pathname), channel, state: meta.state, contentLength: meta.contentLength, mimetype: meta.mimetype, ...coordinate });
    }

    // Schemes drive channel state transitions as their connection lifecycle progresses.
    // {§channels}
    static async setChannelState(
        db: Db,
        { entryId, producerSessionId, channel, state, notify, coordinate }: { entryId: number; producerSessionId: number; channel: string; state: ChannelState; notify?: StreamEventNotify; coordinate?: StreamCoordinate },
    ): Promise<void> {
        const result = await ChannelWrite.#stateStmt(db).all({ state, entry_id: entryId, channel });
        if (result.length === 0) return;
        if (notify === undefined) return;
        const meta = await ChannelWrite.#channelMeta(db).get<ChannelMetaRow>({ entry_id: entryId, channel });
        if (meta === undefined) return;
        notify(meta.workspace_id, { entryId, sessionId: producerSessionId, target: ChannelWrite.#targetUri(meta.scheme, meta.authority, meta.pathname), channel, state: meta.state, contentLength: meta.contentLength, mimetype: meta.mimetype, ...coordinate });
    }

    // The durable half of subscription ownership. Its row identifies what is
    // open; the process-local LiveSubscriptions registry owns the exact callable
    // used by task failure and KILL.
    // {§subscriptions}
    static async openSubscription(
        db: Db,
        { sessionId, entryId, scheme, handle, publishedChannel, source }: {
            sessionId: number; entryId: number; scheme: string; handle: string;
            publishedChannel?: string | null; source?: string;
        },
    ): Promise<number> {
        const row = await ChannelWrite.#openSubStmt(db).get<{ id: number }>({
            session_id: sessionId, entry_id: entryId, scheme, handle,
            published_channel: publishedChannel ?? null, source: source ?? null });
        if (row === undefined) throw new Error("openSubscription: INSERT ... RETURNING produced no row");
        return row.id;
    }

    // {§subscriptions} Return committed notifications; observers run only after ownership release.
    static async closeSubscription(
        db: Db,
        { subscriptionId, result, channelResults = {}, coordinate }: {
            subscriptionId: number;
            result: SchemeResult;
            channelResults?: Readonly<Record<string, ChannelProducerResult>>;
            coordinate?: StreamCoordinate;
        },
    ): Promise<readonly [number, StreamEventPayload][] | null> {
        Results.assertChannelProducerResult(result);
        const exactChannelResults: Record<string, ChannelProducerResult> = Object.fromEntries(
            Object.entries(channelResults).map(([channel, channelResult]) => [
                channel,
                Results.assertChannelProducerResult(channelResult),
            ]),
        );
        const published = await ChannelWrite.#publishedChannelMetaStmt(db).all<SubscriptionChannelMetaRow>({
            subscription_id: subscriptionId });
        const events: [number, StreamEventPayload][] = [];
        for (const meta of published) {
            const channelResult = Object.hasOwn(exactChannelResults, meta.channel)
                ? exactChannelResults[meta.channel]
                : result;
            const state: ChannelState = channelResult.status >= 400 ? "errored" : "closed";
            if (meta.state === state) continue;
            events.push([meta.workspace_id, {
                entryId: meta.entryId,
                sessionId: meta.sessionId,
                target: ChannelWrite.#targetUri(meta.scheme, meta.authority, meta.pathname),
                channel: meta.channel,
                state,
                contentLength: meta.contentLength,
                mimetype: meta.mimetype,
                ...coordinate }]);
        }
        const settled = await ChannelWrite.#closeSubStmt(db).run({
            result: JSON.stringify(result),
            status: result.status,
            channel_results: JSON.stringify(exactChannelResults),
            subscription_id: subscriptionId });
        return settled.changes === 0 ? null : events;
    }

    // Terminal close_status of a finished exec stream, by coordinate pathname —
    // the KILL-on-a-non-running-exec lookup (Exec.kill). null = no closed
    // subscription for that coordinate (unknown exec).
    static async execTerminalStatus(
        db: Db,
        { workspaceId, scheme, authority, pathname }: { workspaceId: number; scheme: string; authority: string; pathname: string },
    ): Promise<number | null> {
        const row = await ChannelWrite.#execTerminalStmt(db).get<{ close_status: number }>({
            workspace_id: workspaceId,
            scheme,
            authority,
            pathname });
        return row?.close_status ?? null;
    }

    // {§exec-target-routing} — the addresses an execution id holds under any runtime.
    static async execAddressesAt(
        db: Db,
        { workspaceId, authority, streamId }: { workspaceId: number; authority: string; streamId: string },
    ): Promise<string[]> {
        const rows = await db.find_exec_runtimes_at_pathname.all<{ pathname: string }>({ workspace_id: workspaceId, authority, stream_id: streamId });
        return rows.map(({ pathname }) => renderAddress({ scheme: "exec", authority, pathname }));
    }

    static async findActiveSubscription(
        db: Db,
        { entryId }: { entryId: number },
    ): Promise<{ id: number; scheme: string; handle: string } | null> {
        const row = await ChannelWrite.#findActiveStmt(db).get<{ id: number; scheme: string; handle: string }>({ entry_id: entryId });
        return row ?? null;
    }

    // The session's still-open subscriptions — the registry-routed reap
    // ({§session-causal-admission}). A cancel iterates these durable identities
    // and invokes each exact callable through LiveSubscriptions, so a
    // backgrounded exec is reaped regardless of AbortSignal-listener timing.
    static async findOpenSubscriptionsForSession(
        db: Db,
        sessionId: number,
    ): Promise<Array<{ id: number; scheme: string }>> {
        return ChannelWrite.#openSubsForSessionStmt(db).all<{ id: number; scheme: string }>({ session_id: sessionId });
    }

    // {§connection-lifecycle} The executions a client operation's loop started that still run, by the stream
    // addresses its rows announced; a loop of any other session has none.
    static async findOpenSubscriptionsForClientLoop(
        db: Db,
        { workspaceId, loopId }: { workspaceId: number; loopId: number },
    ): Promise<number[]> {
        const candidates = await db.find_open_subscriptions_announced_in_loop.all<{ id: number; scheme: string; authority: string; pathname: string; stream: string }>({
            workspace_id: workspaceId, loop_id: loopId });
        return [...new Set(candidates
            .filter(({ scheme, authority, pathname, stream }) => ChannelWrite.#targetUri(scheme, authority, pathname) === stream)
            .map(({ id }) => id))];
    }
}
