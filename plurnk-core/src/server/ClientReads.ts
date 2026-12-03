// The client read surface: one entry with its channels, and the log projection. Split out of Daemon, which keeps the delegating entry points.
import type { Db } from "../core/Db.ts";
import { Knob } from "@plurnk/plurnk-meta";
import type Engine from "../core/Engine.ts";
import { parsePath } from "@plurnk/plurnk-parser";
import { Validator, type ApplicationStream, type ApplicationStreamChannel, type ClientEntryChannel, type EntryReadResult, type LogEntryWire } from "@plurnk/plurnk-contracts";
import LogEntry, { type LogEntryRow } from "./logEntry.ts";
import ClientInput from "./client-input.ts";
import Results from "../core/results.ts";
import RuntimeSession from "../core/RuntimeSession.ts";
import type WorkspaceGate from "../core/WorkspaceGate.ts";
import type WorkspaceResidency from "./WorkspaceResidency.ts";
import { daemonFailure } from "./daemon-results.ts";
import { renderAddress } from "../core/plurnk-uri.ts";
import type { ChannelRow } from "./Daemon.ts";
import type { ComputedClientChannel } from "../core/Dispatcher.ts";

const entryReadResult = (result: unknown): EntryReadResult =>
    Validator.assertEntryReadResult(result);

// {§methods} One channel of one open subscription, as `session_open_streams` selects it: a row whose entry
// has no channel carries none, and a channel's state is one its column's constraint admits.
interface OpenStreamRow {
    readonly id: number;
    readonly entry_id: number;
    readonly session_id: number;
    readonly scheme: string;
    readonly authority: string;
    readonly pathname: string;
    readonly source: string | null;
    readonly opened_at: string;
    readonly channel: string | null;
    readonly state: ApplicationStreamChannel["state"] | null;
    readonly mimetype: string | null;
}

export default class ClientReads {
    readonly #db: Db;
    readonly #engine: Engine;
    readonly #workspaceGate: WorkspaceGate;
    readonly #residency: WorkspaceResidency;

    constructor({ db, engine, workspaceGate, residency }: {
        db: Db;
        engine: Engine;
        workspaceGate: WorkspaceGate;
        residency: WorkspaceResidency;
    }) {
        this.#db = db;
        this.#engine = engine;
        this.#workspaceGate = workspaceGate;
        this.#residency = residency;
    }

    // Contracts {§text-region}: resolve through the scheme's address law,
    // then project one workspace entry without exposing persistence columns.
    async readEntry(args: {
        workspaceId: number;
        sessionId?: number;
        target: string;
        channel?: string;
        offset?: number;
    }): Promise<EntryReadResult> {
        const workspaceId = ClientInput.assertId("entry.read", "workspaceId", args.workspaceId);
        let sessionId: number;
        if (args.sessionId === undefined) {
            if (await this.#db.envelope_get_workspace.get({ id: workspaceId }) === undefined) {
                throw daemonFailure(
                    "daemon:workspace",
                    "workspace-not-found",
                    404,
                    `Workspace ${workspaceId} does not exist.`,
                    { workspaceId },
                );
            }
            sessionId = await RuntimeSession.ensure(this.#db, workspaceId);
        } else {
            sessionId = ClientInput.assertId("entry.read", "sessionId", args.sessionId);
        }
        if (typeof args.target !== "string" || args.target.length === 0) {
            throw daemonFailure(
                "daemon:input",
                "target-invalid",
                400,
                "target is not a non-empty string.",
                {
                    context: "entry.read",
                    field: "target",
                    stage: "input-validation",
                    recovery: "Provide an entry URI.",
                    retryable: false },
            );
        }
        const channel = ClientInput.assertOptionalChannel("entry.read", args.channel);
        if (args.sessionId !== undefined) {
            const session = await this.#db.envelope_get_session_by_id.get<{ workspace_id: number }>({ id: sessionId });
            if (session === undefined) {
                throw daemonFailure(
                    "daemon:session",
                    "session-not-found",
                    404,
                    `Session ${sessionId} does not exist.`,
                    { sessionId },
                );
            }
            if (session.workspace_id !== workspaceId) {
                throw daemonFailure(
                    "daemon:session",
                    "workspace-mismatch",
                    409,
                    `Session ${sessionId} does not belong to workspace ${workspaceId}.`,
                    {
                        sessionId,
                        workspaceId,
                        actualWorkspaceId: session.workspace_id,
                        retryable: false },
                );
            }
        }
        let parsed;
        try {
            parsed = parsePath(args.target);
        } catch {
            parsed = null;
        }
        // {§module-workspace-residency}: sessions own their session-scoped context; inspecting a
        // session:// entry does not lease workspace Functionality.
        const requiresResidency = parsed === null || parsed.kind !== "url" || parsed.scheme !== "session";
        const releaseCapabilities = requiresResidency
            ? await this.#residency.acquire(workspaceId)
            : () => {};
        let releaseWorkspace: (() => void) | undefined;
        try {
            releaseWorkspace = await this.#workspaceGate.acquireTurn(workspaceId, sessionId);
            if (requiresResidency) {
                await this.#residency.reconcile(workspaceId);
            }
            if (parsed === null || parsed.kind !== "url") {
                return entryReadResult(Results.failure(
                    "daemon:entry",
                    "target-invalid",
                    400,
                    `The entry target '${args.target}' is not URL-shaped.`,
                    { entry: null },
                    {
                        target: args.target,
                        stage: "entry-read",
                        recovery: "Use a scheme://path target.",
                        retryable: false },
                ));
            }
            if (args.offset !== undefined && channel === undefined) {
                return entryReadResult(Results.failure(
                    "daemon:entry",
                    "offset-channel-required",
                    400,
                    "An entry offset requires a channel.",
                    { entry: null },
                    {
                        offset: args.offset,
                        stage: "entry-read",
                        recovery: "Select the channel to read from the offset.",
                        retryable: false },
                ));
            }
            if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0)) {
                return entryReadResult(Results.failure(
                    "daemon:entry",
                    "offset-invalid",
                    400,
                    `Entry offset ${args.offset} is not a non-negative safe integer.`,
                    { entry: null },
                    {
                        offset: args.offset,
                        stage: "entry-read",
                        recovery: "Use a non-negative integer offset.",
                        retryable: false },
                ));
            }
            if (parsed.username !== null || parsed.password !== null) {
                return entryReadResult(Results.failure(
                    "daemon:entry",
                    "userinfo-not-allowed",
                    400,
                    "Entry target URL userinfo is not allowed.",
                    { entry: null },
                    {
                        stage: "entry-read",
                        recovery: "Remove credentials from the entry URL.",
                        retryable: false },
                ));
            }
            const acquired = await this.#engine.readClientEntry({
                workspaceId,
                sessionId,
                target: parsed });
            if (acquired === null) {
                return entryReadResult(Results.failure(
                    "daemon:entry",
                    "entry-not-found",
                    404,
                    "No visible entry exists at the requested target.",
                    { entry: null },
                    { target: args.target },
                ));
            }
            if (acquired.kind === "refused") {
                return entryReadResult({ status: acquired.result.status, problem: acquired.result.problem, entry: null });
            }
            if (acquired.kind === "computed") return ClientReads.#computedRead(acquired.target, acquired.channels, channel, args.offset);
            const location = acquired.address;
            const row = await this.#db.entry_read_lookup.get<{ id: number }>({
                workspace_id: workspaceId,
                scheme: location.scheme,
                authority: location.authority,
                pathname: location.pathname });
            if (row === undefined) {
                return entryReadResult(Results.failure(
                    "daemon:entry",
                    "entry-not-found",
                    404,
                    `No visible entry exists at ${location.target}.`,
                    { entry: null },
                    { target: location.target },
                ));
            }
            let channelRows: ChannelRow[];
            if (channel === undefined) {
                channelRows = await this.#db.entry_read_channels.all<ChannelRow>({ entry_id: row.id });
            } else {
                const r = await this.#db.entry_read_channel_slice.get<ChannelRow>({ entry_id: row.id, channel, offset: args.offset ?? 0 });
                if (r === undefined) {
                    const availableChannels = (await this.#db.entry_read_channels.all<ChannelRow>({ entry_id: row.id }))
                        .map(({ name }) => name);
                    return entryReadResult(Results.failure(
                        "daemon:entry",
                        "channel-not-found",
                        404,
                        `Channel #${channel} does not exist at ${location.target}.`,
                        { entry: null },
                        {
                            target: location.target,
                            requestedChannel: channel,
                            availableChannels,
                            ...(availableChannels.length === 0
                                ? {}
                                : { recovery: `Use one of the available channels: ${availableChannels.map((available) => `#${available}`).join(", ")}.` }),
                            retryable: false },
                    ));
                }
                channelRows = [r];
            }
            const channels: Record<string, ClientEntryChannel> = {};
            for (const c of channelRows) {
                channels[c.name] = {
                    content: c.content,
                    contentOffset: c.contentOffset,
                    contentLength: c.contentLength,
                    mimetype: c.mimetype,
                    weight: c.weight,
                    state: c.state };
            }
            return entryReadResult({
                status: 200,
                entry: {
                    entryId: row.id,
                    target: location.target,
                    channels } });
        } finally {
            releaseWorkspace?.();
            releaseCapabilities();
        }
    }

    // {§methods} The channel `target` selects, its fragment's or else its scheme's default, read as
    // `readEntry` reads it, complete: the HTTP form of an address answers with it.
    async readEntryChannel(args: { workspaceId: number; sessionId?: number; target: string }): Promise<EntryReadResult> {
        let parsed;
        try {
            parsed = typeof args.target === "string" ? parsePath(args.target) : null;
        } catch {
            parsed = null;
        }
        const channel = parsed?.kind === "url"
            ? parsed.fragment ?? this.#engine.defaultChannelAt(parsed, args.workspaceId)
            : undefined;
        return this.readEntry({ ...args, ...(channel === undefined ? {} : { channel }) });
    }

    // {§scheme-address} {§text-region} A representation core computes, read as a stored entry is: every
    // channel, or the selected one from its offset in Unicode code points. It is no stored entry, so it names none.
    static #computedRead(
        target: string,
        computed: Readonly<Record<string, ComputedClientChannel>>,
        channel: string | undefined,
        offset: number | undefined,
    ): EntryReadResult {
        if (channel !== undefined && !Object.hasOwn(computed, channel)) {
            // The unnamed default channel is the one an address without a fragment reads; it has no name to offer.
            const availableChannels = Object.keys(computed).filter((name) => name.length > 0);
            return entryReadResult(Results.failure(
                "daemon:entry",
                "channel-not-found",
                404,
                `Channel #${channel} does not exist at ${target}.`,
                { entry: null },
                {
                    target,
                    requestedChannel: channel,
                    availableChannels,
                    ...(availableChannels.length === 0
                        ? {}
                        : { recovery: `Use one of the available channels: ${availableChannels.map((available) => `#${available}`).join(", ")}.` }),
                    retryable: false },
            ));
        }
        const selected = Object.entries(computed).filter(([name]) => channel === undefined || name === channel);
        const channels: Record<string, ClientEntryChannel> = {};
        for (const [name, { content, mimetype, state, weight }] of selected) {
            const points = Array.from(content);
            const from = Math.min(offset ?? 0, points.length);
            channels[name] = {
                content: from === 0 ? content : points.slice(from).join(""),
                contentOffset: from,
                contentLength: points.length,
                mimetype,
                weight,
                state };
        }
        return entryReadResult({ status: 200, entry: { entryId: null, target, channels } });
    }


    // {§methods} — a workspace's journal, the module's primary render input. The session is
    // ownership-verified against the workspace (a workspace reads only its own sessions — the model session included,
    // {§methods-invocation}); entries filter by loop/turn/since-id or the full L/T/S display coordinate, newest first,
    // and `beforeId` pages back through older rows ({§methods}). Core owns the
    // journal + the invariant; the module shapes the entries into ACP messages at its edge.
    async readLog(args: {
        workspaceId: number; sessionId: number;
        loopId?: number; turnId?: number; sinceId?: number; beforeId?: number; limit?: number;
        loopSeq?: number; beforeLoopSeq?: number; afterLoopSeq?: number; lastLoops?: number;
        turnSeq?: number; sequence?: number;
    }): Promise<LogEntryWire[]> {
        const sessionId = await this.#ownedSession("log.read", args);
        const coordinateFields = {
            loopId: args.loopId,
            turnId: args.turnId,
            sinceId: args.sinceId,
            beforeId: args.beforeId,
            loopSeq: args.loopSeq,
            beforeLoopSeq: args.beforeLoopSeq,
            afterLoopSeq: args.afterLoopSeq,
            turnSeq: args.turnSeq,
            sequence: args.sequence };
        for (const [field, value] of Object.entries(coordinateFields)) {
            if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
                throw daemonFailure(
                    "daemon:log",
                    "coordinate-invalid",
                    400,
                    `Log coordinate field '${field}' is not a non-negative safe integer.`,
                    {
                        field,
                        value,
                        stage: "log-read",
                        recovery: "Use a non-negative integer coordinate.",
                        retryable: false },
                );
            }
        }
        if (args.lastLoops !== undefined && (!Number.isSafeInteger(args.lastLoops) || args.lastLoops < 1)) {
            throw daemonFailure(
                "daemon:log",
                "limit-invalid",
                400,
                `Log lastLoops ${args.lastLoops} is not a positive safe integer.`,
                {
                    field: "lastLoops",
                    value: args.lastLoops,
                    stage: "log-read",
                    recovery: "Use a positive integer loop count.",
                    retryable: false },
            );
        }
        if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1)) {
            throw daemonFailure(
                "daemon:log",
                "limit-invalid",
                400,
                `Log limit ${args.limit} is not a positive safe integer.`,
                {
                    field: "limit",
                    value: args.limit,
                    stage: "log-read",
                    recovery: "Use a positive integer log limit.",
                    retryable: false },
            );
        }
        const rows = await this.#db.log_entries_recent.all<LogEntryRow>({
            session_id: sessionId,
            loop_id: args.loopId ?? null, turn_id: args.turnId ?? null, since_id: args.sinceId ?? null, before_id: args.beforeId ?? null,
            loop_seq: args.loopSeq ?? null,
            before_loop_seq: args.beforeLoopSeq ?? null,
            after_loop_seq: args.afterLoopSeq ?? null,
            last_loops: args.lastLoops ?? null,
            turn_seq: args.turnSeq ?? null, sequence: args.sequence ?? null,
            // A caller asks for as many as it likes; the panel's ceiling is what it gets at most.
            limit: Math.min(args.limit ?? Knob.integer("PLURNK_SERVICE_LOG_READ_PAGE", 1), Knob.integer("PLURNK_SERVICE_LOG_READ_MAX", 1)) });
        return rows.map((row) => LogEntry.wire(row));
    }

    // {§methods} The streams the session holds open, in opening order, each with every channel of its entry.
    async readStreams(args: { workspaceId: number; sessionId: number }): Promise<ApplicationStream[]> {
        const sessionId = await this.#ownedSession("streams.read", args);
        const rows = await this.#db.session_open_streams.all<OpenStreamRow>({ session_id: sessionId });
        const opened = new Map<number, { readonly row: OpenStreamRow; readonly channels: ApplicationStreamChannel[] }>();
        for (const row of rows) {
            const stream = opened.get(row.id) ?? { row, channels: [] };
            opened.set(row.id, stream);
            if (row.channel !== null && row.state !== null && row.mimetype !== null) {
                stream.channels.push({ channel: row.channel, state: row.state, mimetype: row.mimetype });
            }
        }
        const out: ApplicationStream[] = [];
        for (const { row, channels } of opened.values()) {
            const openedAtCoord = ClientReads.#openedAt(row.source);
            let aside: string | undefined;
            if (
                openedAtCoord.loopSeq !== undefined &&
                openedAtCoord.turnSeq !== undefined &&
                openedAtCoord.sequence !== undefined
            ) {
                const asideRow = await this.#db.log_entry_aside_at_coordinate.get<{ aside: string | null }>({
                    session_id: row.session_id,
                    loop_seq: openedAtCoord.loopSeq,
                    turn_seq: openedAtCoord.turnSeq,
                    sequence: openedAtCoord.sequence,
                });
                if (typeof asideRow?.aside === "string" && asideRow.aside.trim().length > 0) {
                    aside = asideRow.aside.trim();
                }
            }
            out.push({
                entryId: row.entry_id,
                sessionId: row.session_id,
                target: renderAddress({ scheme: row.scheme, authority: row.authority, pathname: row.pathname }),
                openedAt: row.opened_at,
                ...openedAtCoord,
                ...(aside !== undefined ? { aside } : {}),
                channels,
            });
        }
        return out;
    }

    // The operation a stream began at, from the `log:///<loop>/<turn>/<item>/<op>` source its spawn recorded when it
    // began in a turn ({§subscriptions}); none otherwise.
    static #openedAt(source: string | null): Pick<ApplicationStream, "op" | "loopSeq" | "turnSeq" | "sequence"> {
        const match = source === null ? null : /^log:\/\/\/(\d+)\/(\d+)\/(\d+)\/([^/]+)$/u.exec(source);
        if (match === null) return {};
        const [loopSeq, turnSeq, sequence] = match.slice(1, 4).map(Number);
        const op = match[4];
        return { ...(op ? { op } : {}), loopSeq, turnSeq, sequence };
    }

    // A read names a session of the workspace it reads (a workspace reads only its own sessions — the model session
    // included, {§methods-invocation}): the session's id, or the Problem that refuses it.
    async #ownedSession(context: string, args: { workspaceId: number; sessionId: number }): Promise<number> {
        const workspaceId = ClientInput.assertId(context, "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId(context, "sessionId", args.sessionId);
        const target = await this.#db.envelope_get_session_by_id.get<{ workspace_id: number }>({ id: sessionId });
        if (target === undefined) {
            throw daemonFailure(
                "daemon:session",
                "session-not-found",
                404,
                `Session ${sessionId} does not exist.`,
                { sessionId },
            );
        }
        if (target.workspace_id !== workspaceId) {
            throw daemonFailure(
                "daemon:session",
                "workspace-mismatch",
                409,
                `Session ${sessionId} does not belong to workspace ${workspaceId}.`,
                {
                    sessionId,
                    workspaceId,
                    actualWorkspaceId: target.workspace_id,
                    retryable: false },
            );
        }
        return sessionId;
    }

}
