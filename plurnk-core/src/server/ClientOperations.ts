// {§connection-lifecycle} {§workspace-entries} A person's client operations: each one an administrative loop in the workspace's runtime session with its own
// cancellation scope, the statements it dispatches as client turns, its cancellation, and the file reversals that
// session rewind runs as one such operation. Split out of Daemon, which keeps the delegating port entry points.
import { isRecord, Validator, type ClientEntryDeleteResult, type ClientEntryWriteResult, type PassiveStreamResult, type PlurnkStatement, type RewindReport, type WorkspaceEntryChangedNotification } from "@plurnk/plurnk-contracts";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import { parsePath } from "@plurnk/plurnk-parser";
import { PathMimetype, TEXT_PRIMITIVE_MIMETYPE } from "@plurnk/plurnk-schemes";
import MimetypeBinary from "../content/mimetype-binary.ts";
import DbProjectionCaps from "../schemes/caps/DbProjectionCaps.ts";
import ChannelWrite, { type StreamEventNotify } from "../schemes/ChannelWrite.ts";
import EntryCrud, { entryChannelRevision, entryChannelWireBytes, type EntryData } from "../schemes/_entry-crud.ts";
import EntryReadable from "../schemes/_entry-readable.ts";
import type { PlurnkSchemeContext } from "../schemes/scheme-types.ts";
import { contentHash } from "../sql/content-hash.ts";
import { contentWeight } from "../sql/content-weight.ts";
import type { Db } from "../sql/Db.ts";
import type Engine from "../loop/Engine.ts";
import ErrorDetail from "../sql/ErrorDetail.ts";
import PassiveStreams from "../schemes/PassiveStreams.ts";
import { missDetail, missExtensions, renderAddress } from "../sql/plurnk-uri.ts";
import RuntimeSession from "../session/RuntimeSession.ts";
import SessionCapabilities from "../session/SessionCapabilities.ts";
import type SchemeRegistry from "../schemes/SchemeRegistry.ts";
import Turn from "../session/Turn.ts";
import type WorkspaceGate from "../session/WorkspaceGate.ts";
import Results, { OperationFailureError, type SchemeResult } from "../sql/results.ts";
import ClientInput from "./client-input.ts";
import { daemonFailure } from "./daemon-results.ts";
import Envelope from "./envelope.ts";
import Rewind from "./Rewind.ts";
import type StorageAccounting from "../schemes/StorageAccounting.ts";
import type WorkspaceResidency from "./WorkspaceResidency.ts";

// {§connection-lifecycle} A client operation cancelled mid-way settles its loop with what happened.
const clientOperationCancelled = (reason: unknown): SchemeResult => {
    const said = typeof reason === "string" ? reason : "cancelled";
    return Results.failure("daemon:client", "operation-cancelled", 499, `The client operation was cancelled: ${said}.`, {}, {
        reason: said, stage: "client-action", retryable: false,
    });
};

const clientActionFailure = (error: unknown): SchemeResult => {
    if (error instanceof OperationFailureError) return error.result;
    console.error("Client action failed outside its operation result contract:", error);
    const cause = ErrorDetail.preview(error);
    return Results.failure(
        "daemon:client",
        "action-threw",
        500,
        cause.length > 0
            ? `The client action failed outside its operation result contract: ${cause}`
            : "The client action failed outside its operation result contract.",
        {},
        {
            stage: "client-action",
            retryable: false },
    );
};

export default class ClientOperations {
    readonly #db: Db;
    readonly #engine: Engine;
    readonly #schemes: SchemeRegistry;
    readonly #mimetypes: Mimetypes;
    readonly #storageAccounting: StorageAccounting;
    readonly #notifyStreamEvent: StreamEventNotify;
    readonly #notifyEntryChanged: ((payload: WorkspaceEntryChangedNotification) => void) | undefined;
    readonly #residency: WorkspaceResidency;
    readonly #workspaceGate: WorkspaceGate;
    readonly #assertModelSession: (workspaceId: number, sessionId: number) => Promise<void>;
    readonly #assertSessionOwned: (workspaceId: number, sessionId: number) => Promise<void>;
    readonly #emitLogEntry: (workspaceId: number, logEntryId: number) => Promise<void>;
    // {§connection-lifecycle} Each running client operation's loop, its own cancellation scope and its settlement.
    readonly #loops = new Map<number, {
        readonly workspaceId: number; readonly scope: AbortController; readonly settled: Promise<void>;
    }>();
    readonly #passiveWrites = new Set<Promise<unknown>>();
    // {§session-causal-admission} Every client operation's scope descends from this one, which shutdown aborts:
    // an operation still dispatching, and every execution an operation started, ends with the daemon.
    #scope = new AbortController();

    constructor({
        db,
        engine,
        schemes,
        mimetypes,
        storageAccounting,
        notifyStreamEvent,
        notifyEntryChanged,
        residency,
        workspaceGate,
        assertModelSession,
        assertSessionOwned,
        emitLogEntry,
    }: {
        db: Db;
        engine: Engine;
        schemes: SchemeRegistry;
        mimetypes: Mimetypes;
        storageAccounting: StorageAccounting;
        notifyStreamEvent: StreamEventNotify;
        notifyEntryChanged?: (payload: WorkspaceEntryChangedNotification) => void;
        residency: WorkspaceResidency;
        workspaceGate: WorkspaceGate;
        assertModelSession: (workspaceId: number, sessionId: number) => Promise<void>;
        assertSessionOwned: (workspaceId: number, sessionId: number) => Promise<void>;
        emitLogEntry: (workspaceId: number, logEntryId: number) => Promise<void>;
    }) {
        this.#db = db;
        this.#engine = engine;
        this.#schemes = schemes;
        this.#mimetypes = mimetypes;
        this.#storageAccounting = storageAccounting;
        this.#notifyStreamEvent = notifyStreamEvent;
        this.#notifyEntryChanged = notifyEntryChanged;
        this.#residency = residency;
        this.#workspaceGate = workspaceGate;
        this.#assertModelSession = assertModelSession;
        this.#assertSessionOwned = assertSessionOwned;
        this.#emitLogEntry = emitLogEntry;
    }

    // A boot opens a fresh scope for the operations that follow; shutdown aborts it ({§session-causal-admission}).
    start(): void {
        this.#scope = new AbortController();
    }

    beginStop(reason: string): void {
        this.#scope.abort(reason);
    }

    hasActiveOperations(): boolean {
        return this.#loops.size > 0 || this.#passiveWrites.size > 0;
    }

    // Every operation in flight has settled its loop or passive write.
    async idle(): Promise<void> {
        await Promise.all([
            ...[...this.#loops.values()].map(({ settled }) => settled),
            ...[...this.#passiveWrites].map((write) => write.catch(() => undefined)),
        ]);
    }

    // {§connection-lifecycle} A person's client operation: one administrative loop in the workspace's runtime
    // session, attributed to its actor, reading `log:///` in the session that person acts for
    // ({§connection-lifecycle}).
    async dispatchClientAction(args: {
        workspaceId: number;
        actor: string;
        contextSessionId?: number;
        capabilityScope?: readonly string[] | null;
        statements: PlurnkStatement[];
        onLoop?: (loop: { sessionId: number; loopId: number }) => void;
    }): Promise<Array<{ status: number; [key: string]: unknown }>> {
        const workspaceId = ClientInput.assertId("operation.dispatch-batch", "workspaceId", args.workspaceId);
        const actor = ClientInput.assertActor("operation.dispatch-batch", args.actor);
        const contextSessionId = args.contextSessionId === undefined
            ? undefined
            : ClientInput.assertId("operation.dispatch-batch", "contextSessionId", args.contextSessionId);
        if (contextSessionId !== undefined) await this.#assertModelSession(workspaceId, contextSessionId);
        const { statements } = args;
        if (statements.length === 0) return [];
        return await this.#clientOperation(
            {
                workspaceId,
                actor,
                contextSessionId,
                ...(args.capabilityScope === undefined ? {} : { capabilityScope: args.capabilityScope }),
                onLoop: args.onLoop,
            },
            async (dispatch) => {
                const results: Array<{ status: number; [key: string]: unknown }> = [];
                for (const statement of statements) results.push(await dispatch(statement));
                return results;
            },
        );
    }

    // {§connection-lifecycle} One client operation: the runtime session's administrative loop with its own
    // cancellation scope, settled when the operation ends. Nothing else in the runtime session shares the scope.
    async #clientOperation<T>(
        operation: {
            workspaceId: number;
            actor: string;
            contextSessionId: number | undefined;
            capabilityScope?: readonly string[] | null;
            onLoop?: (loop: { sessionId: number; loopId: number }) => void;
        },
        body: (dispatch: (statement: PlurnkStatement) => Promise<{ status: number; [key: string]: unknown }>) => Promise<T>,
    ): Promise<T> {
        const { workspaceId, actor, contextSessionId, capabilityScope } = operation;
        const sessionId = await RuntimeSession.ensure(this.#db, workspaceId);
        const releaseCapabilities = await this.#residency.acquire(workspaceId);
        try {
            const loopId = await Envelope.ensureClientLoop(this.#db, sessionId, actor);
            const scope = new AbortController();
            const signal = AbortSignal.any([scope.signal, this.#scope.signal]);
            const settled = Promise.withResolvers<void>();
            this.#loops.set(loopId, { workspaceId, scope, settled: settled.promise });
            const unbind = this.#engine.bindLoopSignal(loopId, signal);
            try {
                operation.onLoop?.({ sessionId, loopId });
                const result = await body(async (statement) => {
                    signal.throwIfAborted();
                    return await this.#dispatchClientStatement({
                        workspaceId, sessionId, loopId, actor, statement,
                        contextSessionId: contextSessionId ?? null,
                        ...(capabilityScope === undefined ? {} : { capabilityScope }),
                    });
                });
                signal.throwIfAborted();
                await Envelope.closeClientLoop(this.#db, loopId, { status: 200 });
                return result;
            } catch (error) {
                // A cancelled operation settles cancelled, however its statement in flight ended.
                const failure = signal.aborted ? new OperationFailureError(clientOperationCancelled(signal.reason)) : error;
                await Envelope.closeClientLoop(this.#db, loopId, clientActionFailure(failure));
                throw failure;
            } finally {
                unbind();
                this.#loops.delete(loopId);
                settled.resolve();
            }
        } finally {
            releaseCapabilities();
        }
    }

    // {§connection-lifecycle} Cancel exactly one client operation: its dispatch while it runs, and every execution its
    // rows started that still runs. The rest of the runtime session runs on.
    async cancelLoop(args: { workspaceId: number; loopId: number; reason?: string }): Promise<boolean> {
        const workspaceId = ClientInput.assertId("operation.cancel", "workspaceId", args.workspaceId);
        const loopId = ClientInput.assertId("operation.cancel", "loopId", args.loopId);
        const operation = this.#loops.get(loopId);
        const dispatching = operation !== undefined && operation.workspaceId === workspaceId && !operation.scope.signal.aborted;
        if (dispatching) operation.scope.abort(args.reason ?? "user_cancelled");
        const executions = await ChannelWrite.findOpenSubscriptionsForClientLoop(this.#db, { workspaceId, loopId });
        const reaped = await Promise.all(executions.map((subscriptionId) => this.#engine.cancelSubscription(subscriptionId)));
        return dispatching || reaped.includes(true);
    }

    // {§methods-workspace-create} Cancel a single live stream subscription owned by `sessionId`.
    async cancelStream(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly entryId?: number;
        readonly target?: string;
        readonly coordinate?: string;
    }): Promise<boolean> {
        const workspaceId = ClientInput.assertId("stream.cancel", "workspaceId", args.workspaceId);
        const sessionId = ClientInput.assertId("stream.cancel", "sessionId", args.sessionId);
        await this.#assertSessionOwned(workspaceId, sessionId);
        const rows = await this.#db.session_open_streams.all<{
            id: number;
            entry_id: number;
            session_id: number;
            scheme: string;
            authority: string;
            pathname: string;
            source: string | null;
        }>({ session_id: sessionId });
        if (rows.length === 0) return false;
        const matched = new Set<number>();
        const fallbackTarget = args.target;
        const fallbackCoordinate = args.coordinate;
        for (const row of rows) {
            const targetUri = renderAddress({ scheme: row.scheme, authority: row.authority, pathname: row.pathname });
            if (
                (args.entryId !== undefined && row.entry_id === args.entryId) ||
                (fallbackTarget !== undefined && targetUri === fallbackTarget) ||
                (fallbackCoordinate !== undefined && row.source !== null && row.source.startsWith(`log:///${fallbackCoordinate}/`))
            ) {
                matched.add(row.id);
            }
        }
        if (matched.size === 0 && args.entryId !== undefined) {
            const logRow = await this.#db.log_entry_by_id.get<{
                session_id: number;
                loop_seq: number;
                turn_seq: number;
                sequence: number;
                attrs: string;
            }>({ id: args.entryId });
            if (logRow !== undefined && logRow.session_id === sessionId) {
                const coord = `${logRow.loop_seq}/${logRow.turn_seq}/${logRow.sequence}`;
                let streamTarget: string | undefined;
                try {
                    const parsed: unknown = JSON.parse(logRow.attrs);
                    if (isRecord(parsed) && typeof parsed.stream === "string") streamTarget = parsed.stream;
                } catch {
                    // ignore
                }
                for (const row of rows) {
                    const targetUri = renderAddress({ scheme: row.scheme, authority: row.authority, pathname: row.pathname });
                    if (
                        (streamTarget !== undefined && targetUri === streamTarget) ||
                        (row.source !== null && row.source.startsWith(`log:///${coord}/`))
                    ) {
                        matched.add(row.id);
                    }
                }
            }
        }
        if (matched.size === 0) return false;
        const reaped = await Promise.all([...matched].map((subscriptionId) => this.#engine.cancelSubscription(subscriptionId)));
        return reaped.includes(true);
    }

    async #dispatchClientStatement(args: {
        workspaceId: number;
        sessionId: number;
        loopId: number;
        actor: string;
        statement: PlurnkStatement;
        contextSessionId: number | null;
        capabilityScope?: readonly string[] | null;
    }): Promise<{ status: number; [key: string]: unknown }> {
        const { workspaceId, sessionId, loopId, actor, statement, contextSessionId, capabilityScope } = args;
        return this.#workspaceGate.withTurn(workspaceId, sessionId, async () => {
            await this.#residency.reconcile(workspaceId);
            const { id: turnId } = await Turn.open(this.#db, {
                loopId,
                producer: "client",
                kind: "operation" });
            let turnOpen = true;
            try {
                const entryIds: number[] = [];
                const result = await this.#engine.dispatch({
                    statement, workspaceId, sessionId, loopId, turnId, sequence: 1,
                    origin: "client",
                    client: {
                        contextSessionId,
                        actor,
                        ...(capabilityScope === undefined ? {} : { capabilityScope }),
                    },
                    onDispatch: (logEntryId: number) => { entryIds.push(logEntryId); } });
                await Turn.complete(this.#db, turnId, result.status);
                turnOpen = false;
                for (const logEntryId of entryIds) await this.#emitLogEntry(workspaceId, logEntryId);
                return result;
            } catch (cause) {
                if (turnOpen) {
                    try {
                        await Turn.complete(this.#db, turnId, 500);
                    } catch (completionCause) {
                        throw new AggregateError(
                            [cause, completionCause],
                            `client operation turn ${turnId} failed and could not be completed`,
                        );
                    }
                }
                throw cause;
            }
        }, this.#loops.get(loopId)?.scope.signal);
    }

    // {§log-wire-format} {§methods-workspace-create} — rewind `sessionId`'s conversation history and, when rooted,
    // reverse settled file mutations after `throughId` as one client operation of the acting person ({§connection-lifecycle}).
    async rewindSession(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly actor: string;
        readonly cursorId: string;
        readonly throughId: number;
    }): Promise<RewindReport> {
        const { workspaceId, sessionId, actor, cursorId, throughId } = args;
        const root = (await this.#db.envelope_get_workspace.get<{ project_root: string | null }>({ id: workspaceId }))?.project_root ?? null;
        let fileOutcome: Awaited<ReturnType<typeof Rewind.reverseFiles>> = { restored: [], skipped: [], stopped: null };
        if (root !== null) {
            const candidateRows = await this.#db.log_file_mutations_after_id.all<{ patch: string | null }>({
                session_id: sessionId,
                through_id: throughId,
            });
            if (candidateRows.some((r) => r.patch !== null)) {
                fileOutcome = await this.#clientOperation(
                    { workspaceId, actor, contextSessionId: sessionId },
                    (dispatch) =>
                        Rewind.reverseFiles(
                            {
                                db: this.#db,
                                projectRoot: async () => root,
                                executorTags: (id) => this.#engine.executorTags(id),
                                apply: async (statement) => await dispatch(statement),
                            },
                            { workspaceId, sessionId, throughId },
                        ),
                );
            } else if (candidateRows.length > 0) {
                fileOutcome = await Rewind.reverseFiles(
                    {
                        db: this.#db,
                        projectRoot: async () => root,
                        executorTags: (id) => this.#engine.executorTags(id),
                        apply: async () => {
                            throw new Error("patchless file rows never dispatch reversing statements");
                        },
                    },
                    { workspaceId, sessionId, throughId },
                );
            }
        }
        await Rewind.truncateHistory(this.#db, sessionId, throughId);
        return Validator.assertRewindReport({
            cursorId,
            restored: fileOutcome.restored,
            skipped: fileOutcome.skipped,
            stopped: fileOutcome.stopped,
        });
    }

    static #decodeBase64Payload(context: string, raw: string): Buffer {
        const cleaned = raw.replace(/\s+/gu, "");
        if (cleaned.length % 4 === 1 || /[^A-Za-z0-9+/=]/u.test(cleaned)) {
            throw daemonFailure(
                "daemon:input",
                "encoding-invalid",
                400,
                "content is not valid base64.",
                { context, field: "content", encoding: "base64", stage: "input-validation", retryable: false },
            );
        }
        return Buffer.from(cleaned, "base64");
    }

    static #decodeStrictUtf8(context: string, bytes: Uint8Array, mimetype: string): string {
        try {
            return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
        } catch {
            throw daemonFailure(
                "daemon:input",
                "encoding-invalid",
                400,
                `Payload bytes are not valid UTF-8 for '${mimetype}'.`,
                { context, mimetype, stage: "input-validation", retryable: false },
            );
        }
    }

    // {§methods} {§storage-quota} Write or append a client-writable virtual Extended Storage entry (`session://` or `workspace:///`).
    async writeEntry(args: {
        readonly workspaceId: number;
        readonly sessionId?: number;
        readonly actor?: string;
        readonly target: string;
        readonly channel?: string;
        readonly content?: string;
        readonly bytes?: Uint8Array;
        readonly mimetype?: string;
        readonly encoding?: "utf8" | "base64";
        readonly mode?: "replace" | "append";
        readonly expectedRevision?: string | null;
        readonly createOnly?: boolean;
    }): Promise<ClientEntryWriteResult> {
        const workspaceId = ClientInput.assertId("entry.write", "workspaceId", args.workspaceId);
        const actor = ClientInput.assertActor("entry.write", args.actor ?? "acp://operator");
        const sessionId = args.sessionId === undefined
            ? undefined
            : ClientInput.assertId("entry.write", "sessionId", args.sessionId);
        if (typeof args.target !== "string" || args.target.trim().length === 0) {
            throw daemonFailure(
                "daemon:input",
                "target-invalid",
                400,
                "target must be a non-empty virtual entry URI.",
                {
                    context: "entry.write",
                    field: "target",
                    stage: "input-validation",
                    recovery: "Provide a session://<name>/<path> or workspace:///<path> target URI.",
                    retryable: false,
                },
            );
        }
        if (args.bytes !== undefined && !(args.bytes instanceof Uint8Array)) {
            throw daemonFailure(
                "daemon:input",
                "bytes-invalid",
                400,
                "bytes must be a Uint8Array.",
                { context: "entry.write", field: "bytes", stage: "input-validation", retryable: false },
            );
        }
        if (args.bytes === undefined && typeof args.content !== "string") {
            throw daemonFailure(
                "daemon:input",
                "content-invalid",
                400,
                "content must be a string when bytes is not provided.",
                { context: "entry.write", field: "content", stage: "input-validation", retryable: false },
            );
        }
        if (args.content !== undefined && typeof args.content !== "string") {
            throw daemonFailure(
                "daemon:input",
                "content-invalid",
                400,
                "content must be a string.",
                { context: "entry.write", field: "content", stage: "input-validation", retryable: false },
            );
        }
        if (args.mode !== undefined && args.mode !== "replace" && args.mode !== "append") {
            throw daemonFailure(
                "daemon:input",
                "mode-invalid",
                400,
                "mode must be 'replace' or 'append'.",
                { context: "entry.write", field: "mode", stage: "input-validation", retryable: false },
            );
        }
        if (args.encoding !== undefined && args.encoding !== "utf8" && args.encoding !== "base64") {
            throw daemonFailure(
                "daemon:input",
                "encoding-invalid",
                400,
                "encoding must be 'utf8' or 'base64'.",
                { context: "entry.write", field: "encoding", stage: "input-validation", retryable: false },
            );
        }
        if (args.mimetype !== undefined && (typeof args.mimetype !== "string" || args.mimetype.trim().length === 0)) {
            throw daemonFailure(
                "daemon:input",
                "mimetype-invalid",
                400,
                "mimetype must be a non-empty string.",
                { context: "entry.write", field: "mimetype", stage: "input-validation", retryable: false },
            );
        }
        if (args.createOnly !== undefined && typeof args.createOnly !== "boolean") {
            throw daemonFailure(
                "daemon:input",
                "flag-invalid",
                400,
                "createOnly must be boolean.",
                { context: "entry.write", field: "createOnly", stage: "input-validation", retryable: false },
            );
        }
        if (
            args.expectedRevision !== undefined &&
            args.expectedRevision !== null &&
            (typeof args.expectedRevision !== "string" || args.expectedRevision.trim().length === 0)
        ) {
            throw daemonFailure(
                "daemon:input",
                "revision-invalid",
                400,
                "expectedRevision must be a non-empty string or null.",
                { context: "entry.write", field: "expectedRevision", stage: "input-validation", retryable: false },
            );
        }
        let parsed;
        try {
            parsed = parsePath(args.target);
        } catch {
            parsed = null;
        }
        if (parsed === null || parsed.kind !== "url" || parsed.scheme === "file") {
            throw daemonFailure(
                "daemon:entry",
                "scheme-not-writable",
                400,
                `Target '${args.target}' is not a writable virtual entry URI.`,
                {
                    target: args.target,
                    stage: "entry-write",
                    recovery: "Use workspace.files.write for project files, session://<name>/<path> for session entries, or workspace:///<path> for workspace entries.",
                    retryable: false,
                },
            );
        }
        if (parsed.username !== null || parsed.password !== null) {
            throw daemonFailure(
                "daemon:entry",
                "userinfo-not-allowed",
                400,
                "Entry target URL userinfo is not allowed.",
                { stage: "entry-write", recovery: "Remove credentials from the entry URL.", retryable: false },
            );
        }
        if (parsed.scheme !== "session" && parsed.scheme !== "workspace") {
            throw daemonFailure(
                "daemon:entry",
                "scheme-not-writable",
                400,
                `Scheme '${parsed.scheme}:' is not writable via entry.write.`,
                {
                    target: args.target,
                    scheme: parsed.scheme,
                    stage: "entry-write",
                    recovery: "Use session://<name>/<path> or workspace:///<path>.",
                    retryable: false,
                },
            );
        }
        const authority = parsed.hostname ?? "";
        const pathname = parsed.pathname === "/" ? "" : (parsed.pathname ?? "");
        if (parsed.scheme === "workspace") {
            if (authority !== "") {
                throw daemonFailure(
                    "scheme:workspace",
                    "workspace-authority-unsupported",
                    400,
                    "A workspace:/// address takes no authority.",
                    { recovery: "Use workspace:///<path>.", retryable: false },
                );
            }
            if (pathname === "") {
                throw daemonFailure(
                    "scheme:workspace",
                    "workspace-entity-not-editable",
                    400,
                    "A workspace entity is not an editable entry.",
                    { retryable: false },
                );
            }
        } else {
            if (pathname === "") {
                throw daemonFailure(
                    "scheme:session",
                    "session-entity-not-editable",
                    400,
                    "session://<name> addresses a session actor, not an entry.",
                    { retryable: false },
                );
            }
            if (authority === "") {
                throw daemonFailure(
                    "scheme:session",
                    "named-session-required",
                    400,
                    "A session entry address requires a named session.",
                    { recovery: "Use session://<name>/<path>.", retryable: false },
                );
            }
        }
        const explicitChannel =
            args.channel === undefined ? undefined : ClientInput.assertName("entry.write", "channel", args.channel);
        if (parsed.fragment !== null && explicitChannel !== undefined && parsed.fragment !== explicitChannel) {
            throw daemonFailure(
                "daemon:input",
                "channel-conflict",
                400,
                `Target fragment '#${parsed.fragment}' disagrees with channel '${explicitChannel}'.`,
                {
                    context: "entry.write",
                    target: args.target,
                    channel: explicitChannel,
                    stage: "input-validation",
                    retryable: false,
                },
            );
        }
        const channelName = explicitChannel ?? parsed.fragment ?? "body";
        if (EntryReadable.isDerived(channelName) || (parsed.scheme === "session" && channelName === "json")) {
            throw daemonFailure(
                `scheme:${parsed.scheme}`,
                "channel-derived",
                400,
                `#${channelName} is a derived channel and is not written.`,
                { channel: channelName, retryable: false },
            );
        }
        if (await this.#db.envelope_get_workspace.get({ id: workspaceId }) === undefined) {
            throw daemonFailure(
                "daemon:workspace",
                "workspace-not-found",
                404,
                `Workspace ${workspaceId} does not exist.`,
                { workspaceId },
            );
        }
        if (sessionId !== undefined) {
            await this.#assertModelSession(workspaceId, sessionId);
        }

        const mode = args.mode ?? "replace";
        const canonicalBase = renderAddress({ scheme: parsed.scheme, authority, pathname });
        const canonicalTarget =
            parsed.fragment !== null || explicitChannel !== undefined
                ? `${canonicalBase}#${channelName}`
                : canonicalBase;
        const requestedMimetype = args.mimetype?.trim();

        let runtimeSessionId = 0;
        let runtimeLoopId = 0;
        return await this.#clientOperation(
            {
                workspaceId,
                actor,
                contextSessionId: sessionId,
                onLoop: ({ sessionId: sId, loopId: lId }) => {
                    runtimeSessionId = sId;
                    runtimeLoopId = lId;
                },
            },
            async () =>
                this.#workspaceGate.withTurn(
                    workspaceId,
                    runtimeSessionId,
                    async () => {
                        await this.#residency.reconcile(workspaceId);
                        const existingRow = await this.#db.entry_read_lookup.get<{ id: number }>({
                            workspace_id: workspaceId,
                            scheme: parsed.scheme,
                            authority,
                            pathname,
                        });
                        if (existingRow === undefined && channelName !== "body") {
                            throw daemonFailure(
                                `scheme:${parsed.scheme}`,
                                "entry-not-found",
                                404,
                                missDetail(parsed.scheme, canonicalBase),
                                missExtensions(parsed.scheme, canonicalBase),
                            );
                        }
                        const existingChannels = existingRow === undefined
                            ? []
                            : await this.#db.entry_read_channels.all<{
                                  name: string;
                                  content: string;
                                  mimetype: string;
                                  state: "static" | "active" | "passive" | "closed";
                              }>({ entry_id: existingRow.id });
                        const existingChannel = existingChannels.find((r) => r.name === channelName);
                        const existingWireBytes = existingChannel === undefined
                            ? null
                            : await entryChannelWireBytes(
                                  existingChannel.content,
                                  existingChannel.mimetype,
                                  this.#mimetypes,
                              );
                        const actualRevision = existingWireBytes === null ? null : contentHash(existingWireBytes);

                        if (args.createOnly === true && actualRevision !== null) {
                            throw daemonFailure(
                                "daemon:entry",
                                "entry-revision-conflict",
                                412,
                                `Entry '${canonicalTarget}' already exists.`,
                                {
                                    target: canonicalTarget,
                                    expectedRevision: null,
                                    actualRevision,
                                    retryable: false,
                                },
                            );
                        }
                        if (args.expectedRevision !== undefined) {
                            if (args.expectedRevision === null) {
                                if (actualRevision !== null) {
                                    throw daemonFailure(
                                        "daemon:entry",
                                        "entry-revision-conflict",
                                        412,
                                        `Entry '${canonicalTarget}' already exists.`,
                                        {
                                            target: canonicalTarget,
                                            expectedRevision: null,
                                            actualRevision,
                                            retryable: false,
                                        },
                                    );
                                }
                            } else {
                                const wanted = args.expectedRevision.trim().toLowerCase();
                                if (actualRevision === null || actualRevision !== wanted) {
                                    throw daemonFailure(
                                        "daemon:entry",
                                        "entry-revision-conflict",
                                        412,
                                        `Entry '${canonicalTarget}' revision does not match expected revision.`,
                                        {
                                            target: canonicalTarget,
                                            expectedRevision: args.expectedRevision,
                                            actualRevision,
                                            retryable: false,
                                        },
                                    );
                                }
                            }
                        }

                        const effectiveMimetype =
                            requestedMimetype && requestedMimetype.length > 0
                                ? requestedMimetype
                                : existingChannel?.mimetype ??
                                  (await PathMimetype.resolve(
                                      pathname,
                                      args.bytes !== undefined
                                          ? "application/octet-stream"
                                          : TEXT_PRIMITIVE_MIMETYPE,
                                      this.#mimetypes,
                                  ));
                        const isBinary = await MimetypeBinary.isBinaryMimetype(effectiveMimetype, this.#mimetypes);

                        let nextWireBytes: Buffer;
                        let nextStoredContent: string;
                        let rawEditBody: string;

                        if (isBinary) {
                            let inputBytes: Buffer;
                            if (args.bytes !== undefined) {
                                inputBytes = Buffer.from(
                                    args.bytes.buffer,
                                    args.bytes.byteOffset,
                                    args.bytes.byteLength,
                                );
                            } else if (args.encoding === "utf8") {
                                inputBytes = Buffer.from(args.content ?? "", "utf8");
                            } else {
                                inputBytes = ClientOperations.#decodeBase64Payload("entry.write", args.content ?? "");
                            }
                            nextWireBytes =
                                mode === "append" && existingWireBytes !== null
                                    ? Buffer.concat([existingWireBytes, inputBytes])
                                    : inputBytes;
                            nextStoredContent = nextWireBytes.toString("base64");
                            rawEditBody = `[binary ${effectiveMimetype} (${nextWireBytes.byteLength} bytes)]`;
                        } else {
                            let inputText: string;
                            if (args.bytes !== undefined) {
                                inputText = ClientOperations.#decodeStrictUtf8(
                                    "entry.write",
                                    args.bytes,
                                    effectiveMimetype,
                                );
                            } else if (args.encoding === "base64") {
                                const decoded = ClientOperations.#decodeBase64Payload(
                                    "entry.write",
                                    args.content ?? "",
                                );
                                inputText = ClientOperations.#decodeStrictUtf8(
                                    "entry.write",
                                    decoded,
                                    effectiveMimetype,
                                );
                            } else {
                                inputText = args.content ?? "";
                            }
                            rawEditBody = inputText;
                            nextStoredContent =
                                mode === "append" &&
                                existingChannel !== undefined &&
                                existingChannel.content.length > 0
                                    ? existingChannel.content.endsWith("\n")
                                        ? `${existingChannel.content}${inputText}`
                                        : `${existingChannel.content}\n${inputText}`
                                    : inputText;
                            nextWireBytes = Buffer.from(nextStoredContent, "utf8");
                        }

                        const existingStoredBytes =
                            existingChannel === undefined ? 0 : Buffer.byteLength(existingChannel.content, "utf8");
                        const newStoredBytes = Buffer.byteLength(nextStoredContent, "utf8");
                        const deltaBytes = newStoredBytes - existingStoredBytes;
                        const isShrinkingReplacement = existingChannel !== undefined && deltaBytes < 0;
                        if (!isShrinkingReplacement && deltaBytes > 0) {
                            await this.#storageAccounting.assertWriteAdmitted({
                                workspaceId,
                                estimatedDeltaBytes: deltaBytes,
                                operation: "entry.write",
                            });
                        } else if (!isShrinkingReplacement && existingChannel === undefined) {
                            await this.#storageAccounting.assertWriteAdmitted({
                                workspaceId,
                                estimatedDeltaBytes: Math.max(1, newStoredBytes),
                                operation: "entry.write",
                            });
                        }

                        const statement: PlurnkStatement = {
                            op: "edit",
                            aside: null,
                            headers: null,
                            target: parsed,
                            lineMarker: mode === "append" ? { marks: [-1] } : { marks: [1, -1] },
                            matcher: null,
                            body: rawEditBody,
                            position: { line: 0, column: 0 },
                        };

                        const { id: turnId } = await Turn.open(this.#db, {
                            loopId: runtimeLoopId,
                            producer: "client",
                            kind: "operation",
                        });
                        let turnOpen = true;
                        const entryIds: number[] = [];
                        try {
                            const useStandardTextDispatch =
                                !isBinary &&
                                channelName === "body" &&
                                (requestedMimetype === undefined || requestedMimetype === existingChannel?.mimetype) &&
                                !isShrinkingReplacement;

                            let status: number;
                            let entryId: number | null;
                            let created: boolean;

                            if (useStandardTextDispatch) {
                                const result = await this.#engine.dispatch({
                                    statement,
                                    workspaceId,
                                    sessionId: runtimeSessionId,
                                    loopId: runtimeLoopId,
                                    turnId,
                                    sequence: 1,
                                    origin: "client",
                                    client: {
                                        contextSessionId: sessionId ?? null,
                                        actor,
                                    },
                                    onDispatch: (logEntryId: number) => {
                                        entryIds.push(logEntryId);
                                    },
                                });
                                await Turn.complete(this.#db, turnId, result.status);
                                turnOpen = false;
                                for (const logEntryId of entryIds) await this.#emitLogEntry(workspaceId, logEntryId);
                                if (result.status >= 400) {
                                    throw new OperationFailureError(Results.assert(result));
                                }
                                status = result.status;
                                const afterRow = await this.#db.entry_read_lookup.get<{ id: number }>({
                                    workspace_id: workspaceId,
                                    scheme: parsed.scheme,
                                    authority,
                                    pathname,
                                });
                                const afterChannels =
                                    afterRow === undefined
                                        ? []
                                        : await this.#db.entry_read_channels.all<{
                                              name: string;
                                              content: string;
                                              mimetype: string;
                                          }>({ entry_id: afterRow.id });
                                const afterCh = afterChannels.find((r) => r.name === channelName);
                                const finalMimetype = afterCh?.mimetype ?? effectiveMimetype;
                                const finalWire =
                                    afterCh !== undefined
                                        ? await entryChannelWireBytes(afterCh.content, finalMimetype, this.#mimetypes)
                                        : nextWireBytes;
                                return Validator.assertClientEntryWriteResult({
                                    entryId: afterRow?.id ?? null,
                                    target: canonicalTarget,
                                    channel: channelName,
                                    mimetype: finalMimetype,
                                    created: status === 201,
                                    changed: status !== 304,
                                    bytes: finalWire.byteLength,
                                    revision: contentHash(finalWire),
                                });
                            }

                            const schemeCtx: PlurnkSchemeContext = {
                                db: this.#db,
                                workspaceId,
                                sessionId: runtimeSessionId,
                                loopId: runtimeLoopId,
                                turnId,
                                sequence: 1,
                                writer: "client",
                                client: {
                                    contextSessionId: sessionId ?? null,
                                    actor,
                                },
                                signal: this.#loops.get(runtimeLoopId)?.scope.signal,
                                mimetypes: this.#mimetypes,
                                weigh: contentWeight,
                                defaultChannelFor: (scheme) => this.#schemes.defaultChannelFor(scheme, workspaceId),
                                ...(parsed.scheme === "workspace"
                                    ? {
                                          entryChangedChannel: channelName,
                                          entryEventOverride:
                                              existingRow === undefined || existingChannel === undefined
                                                  ? ("create" as const)
                                                  : ("write" as const),
                                          entryChangedNotify: (payload) => {
                                              this.#notifyEntryChanged?.(payload);
                                          },
                                      }
                                    : {}),
                            };

                            const capabilityDenial = await SessionCapabilities.admitStatement({
                                db: this.#db,
                                schemes: this.#schemes,
                                statement,
                                ctx: schemeCtx,
                            });
                            if (capabilityDenial !== null) {
                                const failResult = Results.assert(capabilityDenial);
                                const logId = await this.#engine.recordClientLogEntry({
                                    statement,
                                    result: failResult,
                                    workspaceId,
                                    sessionId: runtimeSessionId,
                                    loopId: runtimeLoopId,
                                    turnId,
                                });
                                await Turn.complete(this.#db, turnId, failResult.status);
                                turnOpen = false;
                                await this.#emitLogEntry(workspaceId, logId);
                                throw new OperationFailureError(failResult);
                            }

                            if (!isBinary) {
                                const formatError = await new DbProjectionCaps(schemeCtx).validateContent(
                                    nextStoredContent,
                                    effectiveMimetype,
                                    existingChannel?.content ?? null,
                                );
                                if (formatError !== null) {
                                    const failResult = Results.failure(
                                        `scheme:${parsed.scheme}`,
                                        "edit-format-invalid",
                                        422,
                                        `The edit produces invalid ${effectiveMimetype}: ${formatError}`,
                                        {},
                                        { mimetype: effectiveMimetype, retryable: false },
                                    );
                                    const logId = await this.#engine.recordClientLogEntry({
                                        statement,
                                        result: failResult,
                                        workspaceId,
                                        sessionId: runtimeSessionId,
                                        loopId: runtimeLoopId,
                                        turnId,
                                    });
                                    await Turn.complete(this.#db, turnId, failResult.status);
                                    turnOpen = false;
                                    await this.#emitLogEntry(workspaceId, logId);
                                    throw new OperationFailureError(failResult);
                                }
                            }

                            if (
                                existingChannel !== undefined &&
                                nextStoredContent === existingChannel.content &&
                                effectiveMimetype === existingChannel.mimetype
                            ) {
                                status = 304;
                                entryId = existingRow?.id ?? null;
                                created = false;
                                const logId = await this.#engine.recordClientLogEntry({
                                    statement,
                                    result: { status: 304 },
                                    workspaceId,
                                    sessionId: runtimeSessionId,
                                    loopId: runtimeLoopId,
                                    turnId,
                                });
                                await Turn.complete(this.#db, turnId, 304);
                                turnOpen = false;
                                await this.#emitLogEntry(workspaceId, logId);
                            } else {
                                const channels: Record<string, EntryData["channels"][string]> = {};
                                for (const ch of existingChannels) {
                                    if (EntryReadable.isDerived(ch.name)) continue;
                                    channels[ch.name] = {
                                        content: ch.content,
                                        mimetype: ch.mimetype,
                                        state: ch.state,
                                    };
                                }
                                channels[channelName] = isBinary
                                    ? { content: "", bytes: nextWireBytes, mimetype: effectiveMimetype }
                                    : { content: nextStoredContent, mimetype: effectiveMimetype };
                                const written = await EntryCrud.writeEntry(
                                    { authority, pathname },
                                    { channels },
                                    schemeCtx,
                                    parsed.scheme,
                                );
                                if (written.status >= 400) {
                                    const failResult = Results.assert(written);
                                    const logId = await this.#engine.recordClientLogEntry({
                                        statement,
                                        result: failResult,
                                        workspaceId,
                                        sessionId: runtimeSessionId,
                                        loopId: runtimeLoopId,
                                        turnId,
                                    });
                                    await Turn.complete(this.#db, turnId, failResult.status);
                                    turnOpen = false;
                                    await this.#emitLogEntry(workspaceId, logId);
                                    throw new OperationFailureError(failResult);
                                }
                                if (
                                    channelName === "body" &&
                                    isBinary &&
                                    written.entryId !== null &&
                                    existingChannels.some((c) => c.name === EntryReadable.CHANNEL)
                                ) {
                                    await this.#db.crud_delete_readable_channel.run({ entry_id: written.entryId });
                                }
                                if (deltaBytes < 0) {
                                    await this.#storageAccounting.noteContentDeletion({ workspaceId });
                                }
                                created = existingRow === undefined || existingChannel === undefined;
                                status = created ? 201 : 200;
                                entryId = written.entryId;
                                const logId = await this.#engine.recordClientLogEntry({
                                    statement,
                                    result: { status },
                                    workspaceId,
                                    sessionId: runtimeSessionId,
                                    loopId: runtimeLoopId,
                                    turnId,
                                });
                                await Turn.complete(this.#db, turnId, status);
                                turnOpen = false;
                                await this.#emitLogEntry(workspaceId, logId);
                            }

                            return Validator.assertClientEntryWriteResult({
                                entryId,
                                target: canonicalTarget,
                                channel: channelName,
                                mimetype: effectiveMimetype,
                                created,
                                changed: status !== 304,
                                bytes: nextWireBytes.byteLength,
                                revision: contentHash(nextWireBytes),
                            });
                        } catch (cause) {
                            if (turnOpen) {
                                try {
                                    await Turn.complete(this.#db, turnId, 500);
                                } catch (completionCause) {
                                    throw new AggregateError(
                                        [cause, completionCause],
                                        `client entry.write turn ${turnId} failed and could not be completed`,
                                    );
                                }
                            }
                            throw cause;
                        }
                    },
                    this.#loops.get(runtimeLoopId)?.scope.signal,
                ),
        );
    }

    // {§methods} {§storage-quota} Delete a client-writable virtual Extended Storage entry or named channel (`session://` or `workspace:///`),
    // exempt from 507 storage quota so deletions reclaim space when a workspace is over quota.
    async deleteEntry(args: {
        readonly workspaceId: number;
        readonly sessionId?: number;
        readonly contextSessionId?: number;
        readonly actor?: string;
        readonly target: string;
        readonly channel?: string;
        readonly expectedRevision?: string | null;
    }): Promise<ClientEntryDeleteResult> {
        const workspaceId = ClientInput.assertId("entry.delete", "workspaceId", args.workspaceId);
        const actor = ClientInput.assertActor("entry.delete", args.actor ?? "acp://operator");
        const rawSessionId = args.sessionId ?? args.contextSessionId;
        const sessionId =
            rawSessionId === undefined ? undefined : ClientInput.assertId("entry.delete", "sessionId", rawSessionId);
        if (typeof args.target !== "string" || args.target.trim().length === 0) {
            throw daemonFailure(
                "daemon:input",
                "target-invalid",
                400,
                "target must be a non-empty virtual entry URI.",
                {
                    context: "entry.delete",
                    field: "target",
                    stage: "input-validation",
                    recovery: "Provide a session://<name>/<path> or workspace:///<path> target URI.",
                    retryable: false,
                },
            );
        }
        const explicitChannel =
            args.channel === undefined ? undefined : ClientInput.assertName("entry.delete", "channel", args.channel);
        if (
            args.expectedRevision !== undefined &&
            args.expectedRevision !== null &&
            (typeof args.expectedRevision !== "string" || args.expectedRevision.trim().length === 0)
        ) {
            throw daemonFailure(
                "daemon:input",
                "revision-invalid",
                400,
                "expectedRevision must be a non-empty string.",
                { context: "entry.delete", field: "expectedRevision", stage: "input-validation", retryable: false },
            );
        }
        let parsed;
        try {
            parsed = parsePath(args.target);
        } catch {
            parsed = null;
        }
        if (parsed === null || parsed.kind !== "url" || parsed.scheme === "file") {
            throw daemonFailure(
                "daemon:entry",
                "scheme-not-deletable",
                400,
                `Target '${args.target}' is not a deletable virtual entry URI.`,
                {
                    target: args.target,
                    stage: "entry-delete",
                    recovery: "Use workspace.files.delete for project files, session://<name>/<path> for session entries, or workspace:///<path> for workspace entries.",
                    retryable: false,
                },
            );
        }
        if (parsed.username !== null || parsed.password !== null) {
            throw daemonFailure(
                "daemon:entry",
                "userinfo-not-allowed",
                400,
                "Entry target URL userinfo is not allowed.",
                { stage: "entry-delete", recovery: "Remove credentials from the entry URL.", retryable: false },
            );
        }
        if (parsed.scheme !== "session" && parsed.scheme !== "workspace") {
            throw daemonFailure(
                "daemon:entry",
                "scheme-not-deletable",
                400,
                `Scheme '${parsed.scheme}:' is not deletable via entry.delete.`,
                {
                    target: args.target,
                    scheme: parsed.scheme,
                    stage: "entry-delete",
                    recovery: "Use session://<name>/<path> or workspace:///<path>.",
                    retryable: false,
                },
            );
        }
        if (parsed.scheme === "session" && sessionId === undefined) {
            throw daemonFailure(
                "daemon:entry",
                "session-required",
                400,
                "Deleting a session:// entry requires a sessionId.",
                {
                    target: args.target,
                    scheme: "session",
                    stage: "entry-delete",
                    retryable: false,
                },
            );
        }
        const authority = parsed.hostname ?? "";
        const pathname = parsed.pathname === "/" ? "" : (parsed.pathname ?? "");
        if (parsed.scheme === "workspace") {
            if (authority !== "") {
                throw daemonFailure(
                    "scheme:workspace",
                    "workspace-authority-unsupported",
                    400,
                    "A workspace:/// address takes no authority.",
                    { recovery: "Use workspace:///<path>.", retryable: false },
                );
            }
            if (pathname === "") {
                throw daemonFailure(
                    "scheme:workspace",
                    "workspace-entity-not-editable",
                    400,
                    "A workspace entity is not a deletable entry.",
                    { retryable: false },
                );
            }
        } else {
            if (pathname === "") {
                throw daemonFailure(
                    "scheme:session",
                    "session-entity-not-editable",
                    400,
                    "session://<name> addresses a session actor, not a scratch entry.",
                    { retryable: false },
                );
            }
            if (authority === "") {
                throw daemonFailure(
                    "scheme:session",
                    "named-session-required",
                    400,
                    "A session entry address requires a named session.",
                    { recovery: "Use session://<name>/<path>.", retryable: false },
                );
            }
        }
        const effectiveChannel = explicitChannel ?? (parsed.fragment ?? undefined);
        if (
            effectiveChannel !== undefined &&
            (EntryReadable.isDerived(effectiveChannel) || (parsed.scheme === "session" && effectiveChannel === "json"))
        ) {
            throw daemonFailure(
                `scheme:${parsed.scheme}`,
                "channel-derived",
                400,
                `#${effectiveChannel} is a derived channel and cannot be deleted directly.`,
                { channel: effectiveChannel, retryable: false },
            );
        }
        if (await this.#db.envelope_get_workspace.get({ id: workspaceId }) === undefined) {
            throw daemonFailure(
                "daemon:workspace",
                "workspace-not-found",
                404,
                `Workspace ${workspaceId} does not exist.`,
                { workspaceId },
            );
        }
        if (sessionId !== undefined) {
            await this.#assertModelSession(workspaceId, sessionId);
        }

        const canonicalBase = renderAddress({ scheme: parsed.scheme, authority, pathname });
        const canonicalTarget =
            effectiveChannel !== undefined ? `${canonicalBase}#${effectiveChannel}` : canonicalBase;
        const killParsed = parsePath(canonicalTarget);
        if (killParsed === null || killParsed.kind !== "url") {
            throw daemonFailure(
                "daemon:input",
                "target-invalid",
                400,
                `Invalid entry target '${canonicalTarget}'.`,
                { target: canonicalTarget, retryable: false },
            );
        }

        let runtimeSessionId = 0;
        let runtimeLoopId = 0;
        return await this.#clientOperation(
            {
                workspaceId,
                actor,
                contextSessionId: sessionId,
                onLoop: ({ sessionId: sId, loopId: lId }) => {
                    runtimeSessionId = sId;
                    runtimeLoopId = lId;
                },
            },
            async () =>
                this.#workspaceGate.withTurn(
                    workspaceId,
                    runtimeSessionId,
                    async () => {
                        await this.#residency.reconcile(workspaceId);
                        const existingRow = await this.#db.entry_read_lookup.get<{ id: number }>({
                            workspace_id: workspaceId,
                            scheme: parsed.scheme,
                            authority,
                            pathname,
                        });
                        if (existingRow === undefined) {
                            throw daemonFailure(
                                "daemon:entry",
                                "entry-not-found",
                                404,
                                missDetail(parsed.scheme, canonicalBase),
                                missExtensions(parsed.scheme, canonicalBase),
                            );
                        }
                        const existingChannels = await this.#db.entry_read_channels.all<{
                            name: string;
                            content: string;
                            mimetype: string;
                        }>({ entry_id: existingRow.id });
                        const revisionChannel =
                            effectiveChannel !== undefined
                                ? existingChannels.find((c) => c.name === effectiveChannel)
                                : (existingChannels.find((c) => c.name === "body") ?? existingChannels[0]);
                        if (effectiveChannel !== undefined && revisionChannel === undefined) {
                            throw daemonFailure(
                                "daemon:entry",
                                "channel-not-found",
                                404,
                                `No channel named #${effectiveChannel} exists at ${canonicalBase}.`,
                                { target: canonicalBase, channel: effectiveChannel, retryable: false },
                            );
                        }
                        const deletedRevision =
                            revisionChannel === undefined
                                ? null
                                : await entryChannelRevision(
                                      revisionChannel.content,
                                      revisionChannel.mimetype,
                                      this.#mimetypes,
                                  );
                        if (args.expectedRevision !== undefined) {
                            const wanted =
                                args.expectedRevision === null ? null : args.expectedRevision.trim().toLowerCase();
                            if (wanted === null || deletedRevision === null || deletedRevision !== wanted) {
                                throw daemonFailure(
                                    "daemon:entry",
                                    "entry-revision-conflict",
                                    412,
                                    `Entry '${canonicalTarget}' revision does not match expected revision.`,
                                    {
                                        target: canonicalTarget,
                                        expectedRevision: args.expectedRevision,
                                        actualRevision: deletedRevision,
                                        retryable: false,
                                    },
                                );
                            }
                        }

                        const killStatement: PlurnkStatement = {
                            op: "kill",
                            aside: null,
                            headers: null,
                            remote: null,
                            target: killParsed,
                            lineMarker: null,
                            matcher: null,
                            body: null,
                            position: { line: 0, column: 0 },
                        };
                        const { id: turnId } = await Turn.open(this.#db, {
                            loopId: runtimeLoopId,
                            producer: "client",
                            kind: "operation",
                        });
                        let turnOpen = true;
                        const entryIds: number[] = [];
                        try {
                            const result = await this.#engine.dispatch({
                                statement: killStatement,
                                workspaceId,
                                sessionId: runtimeSessionId,
                                loopId: runtimeLoopId,
                                turnId,
                                sequence: 1,
                                origin: "client",
                                client: {
                                    contextSessionId: sessionId ?? null,
                                    actor,
                                },
                                onDispatch: (logEntryId: number) => {
                                    entryIds.push(logEntryId);
                                },
                            });
                            await Turn.complete(this.#db, turnId, result.status);
                            turnOpen = false;
                            for (const logEntryId of entryIds) await this.#emitLogEntry(workspaceId, logEntryId);
                            if (result.status >= 400) {
                                throw new OperationFailureError(Results.assert(result));
                            }
                            return Validator.assertClientEntryDeleteResult({
                                deleted: true,
                                target: canonicalBase,
                                ...(effectiveChannel !== undefined ? { channel: effectiveChannel } : {}),
                                previousRevision: deletedRevision,
                            });
                        } catch (cause) {
                            if (turnOpen) {
                                try {
                                    await Turn.complete(this.#db, turnId, 500);
                                } catch (completionCause) {
                                    throw new AggregateError(
                                        [cause, completionCause],
                                        `client entry.delete turn ${turnId} failed and could not be completed`,
                                    );
                                }
                            }
                            throw cause;
                        }
                    },
                    this.#loops.get(runtimeLoopId)?.scope.signal,
                ),
        );
    }

    #trackPassiveWrite<T>(work: () => Promise<T>): Promise<T> {
        const promise = work();
        this.#passiveWrites.add(promise);
        return promise.finally(() => {
            this.#passiveWrites.delete(promise);
        });
    }

    async appendPassiveStream(args: {
        workspaceId: number;
        target: string;
        content: string;
        mimetype?: string;
        mode?: "append" | "replace";
        sessionId?: number;
    }): Promise<PassiveStreamResult> {
        return this.#trackPassiveWrite(async () => {
            const workspaceId = ClientInput.assertId("stream.append", "workspaceId", args.workspaceId);
            const sessionId = args.sessionId === undefined
                ? undefined
                : ClientInput.assertId("stream.append", "sessionId", args.sessionId);
            if (await this.#db.envelope_get_workspace.get({ id: workspaceId }) === undefined) {
                throw daemonFailure(
                    "daemon:workspace",
                    "workspace-not-found",
                    404,
                    `Workspace ${workspaceId} does not exist.`,
                    { workspaceId },
                );
            }
            if (sessionId !== undefined) {
                await this.#assertModelSession(workspaceId, sessionId);
            }
            if (typeof args.content === "string" && args.content.length > 0) {
                await this.#storageAccounting.assertWriteAdmitted({
                    workspaceId,
                    estimatedDeltaBytes: Buffer.byteLength(args.content, "utf8"),
                    operation: "stream.append",
                });
            }
            return PassiveStreams.append({
                db: this.#db,
                schemes: this.#schemes,
                mimetypes: this.#mimetypes,
                workspaceId,
                target: args.target,
                content: args.content,
                ...(args.mimetype === undefined ? {} : { mimetype: args.mimetype }),
                ...(args.mode === undefined ? {} : { mode: args.mode }),
                ...(sessionId === undefined ? {} : { sessionId }),
                notify: this.#notifyStreamEvent,
            });
        });
    }

    async closePassiveStream(args: {
        workspaceId: number;
        target: string;
    }): Promise<PassiveStreamResult> {
        return this.#trackPassiveWrite(async () => {
            const workspaceId = ClientInput.assertId("stream.close", "workspaceId", args.workspaceId);
            if (await this.#db.envelope_get_workspace.get({ id: workspaceId }) === undefined) {
                throw daemonFailure(
                    "daemon:workspace",
                    "workspace-not-found",
                    404,
                    `Workspace ${workspaceId} does not exist.`,
                    { workspaceId },
                );
            }
            return PassiveStreams.close({
                db: this.#db,
                schemes: this.#schemes,
                workspaceId,
                target: args.target,
                notify: this.#notifyStreamEvent,
            });
        });
    }
}
