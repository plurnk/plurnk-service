// A person's client operations: each one an administrative loop in the workspace's runtime session with its own
// cancellation scope, the statements it dispatches as client turns, its cancellation, and the file reversals that
// session rewind runs as one such operation. Split out of Daemon, which keeps the delegating port entry points.
import { isRecord, Validator, type ClientEntryWriteResult, type PassiveStreamResult, type PlurnkStatement, type RewindReport } from "@plurnk/plurnk-contracts";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import { parsePath } from "@plurnk/plurnk-parser";
import ChannelWrite, { type StreamEventNotify } from "../schemes/ChannelWrite.ts";
import type { Db } from "../sql/Db.ts";
import type Engine from "../loop/Engine.ts";
import ErrorDetail from "../sql/ErrorDetail.ts";
import PassiveStreams from "../schemes/PassiveStreams.ts";
import { renderAddress } from "../sql/plurnk-uri.ts";
import RuntimeSession from "../session/RuntimeSession.ts";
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
                        workspaceId, sessionId, loopId, statement,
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
        statement: PlurnkStatement;
        contextSessionId: number | null;
        capabilityScope?: readonly string[] | null;
    }): Promise<{ status: number; [key: string]: unknown }> {
        const { workspaceId, sessionId, loopId, statement, contextSessionId, capabilityScope } = args;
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

    // {§methods} {§storage-quota} Write or append a client-writable virtual Extended Storage entry (`session://` or `workspace:///`).
    async writeEntry(args: {
        readonly workspaceId: number;
        readonly sessionId?: number;
        readonly actor?: string;
        readonly target: string;
        readonly content: string;
        readonly mode?: "replace" | "append";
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
        if (typeof args.content !== "string") {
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
        if (await this.#db.envelope_get_workspace.get({ id: workspaceId }) === undefined) {
            throw daemonFailure(
                "daemon:workspace",
                "workspace-not-found",
                404,
                `Workspace ${workspaceId} does not exist.`,
                { workspaceId },
            );
        }
        const mode = args.mode ?? "replace";
        const statement: PlurnkStatement = {
            op: "edit",
            aside: null,
            headers: null,
            target: parsed,
            lineMarker: mode === "append" ? { marks: [-1] } : { marks: [1, -1] },
            matcher: null,
            body: args.content,
            position: { line: 0, column: 0 },
        };
        const [result] = await this.dispatchClientAction({
            workspaceId,
            actor,
            ...(sessionId !== undefined ? { contextSessionId: sessionId } : {}),
            statements: [statement],
        });
        if (result === undefined || result.status >= 400) {
            throw new OperationFailureError(Results.assert(result ?? { status: 500 }));
        }
        const authority = parsed.scheme === "session" ? (parsed.hostname ?? "") : "";
        const pathname = parsed.pathname === "/" ? "" : (parsed.pathname ?? "");
        const channelName = parsed.fragment ?? "body";
        const row = await this.#db.entry_read_lookup.get<{ id: number }>({
            workspace_id: workspaceId,
            scheme: parsed.scheme,
            authority,
            pathname,
        });
        const channelRows = row === undefined
            ? []
            : await this.#db.entry_read_channels.all<{ name: string; content: string; mimetype: string }>({
                  entry_id: row.id,
              });
        const channel = channelRows.find((r) => r.name === channelName);
        const canonicalBase = renderAddress({ scheme: parsed.scheme, authority, pathname });
        const canonicalTarget = parsed.fragment !== null ? `${canonicalBase}#${parsed.fragment}` : canonicalBase;
        return Validator.assertClientEntryWriteResult({
            entryId: row?.id ?? null,
            target: canonicalTarget,
            channel: channelName,
            mimetype: channel?.mimetype ?? "text/plain",
            created: result.status === 201,
            changed: result.status !== 304,
            bytes: Buffer.byteLength(channel?.content ?? args.content, "utf8"),
        });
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
