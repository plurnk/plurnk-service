// The durable writes a turn makes beside its packet: environment and stream deltas, filesystem fictions, message arrivals. Split out of TurnRunner.
import type { Db } from "../sql/Db.ts";
import { type FsDivergence } from "../schemes/git-membership.ts";
import { type GitStatusSnapshot } from "../schemes/git-state.ts";
import { editedSpan } from "../content/index.ts";
import ReadResolve from "../content/read-resolve.ts";
import ReadProjector from "../content/read-projector.ts";
import TurnSource from "../schemes/TurnSource.ts";
import { loopOutcome } from "../session/LoopOutcome.ts";
import { authorityParts } from "../sql/plurnk-uri.ts";
import Results, { type SchemeResult } from "../sql/results.ts";
import TerminalResult from "../session/TerminalResult.ts";
import LoopLifecycle from "../session/LoopLifecycle.ts";
import SessionControlAddress from "../session/SessionControlAddress.ts";
import Turn from "../session/Turn.ts";
import AdministrativeLoop from "../session/AdministrativeLoop.ts";
import RuntimeSession from "../session/RuntimeSession.ts";
import LogBody from "../content/LogBody.ts";
import LogVisibility from "../content/LogVisibility.ts";
import { Knob } from "@plurnk/plurnk-meta";
import { TextCoordinates, type Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import { isDefaultExteriorActor, isRecord, type ExteriorActorProfile, type JsonSchema } from "@plurnk/plurnk-contracts";
import ChannelSegments from "../schemes/ChannelSegments.ts";
import PacketWire, { type StoredLogRow } from "../packet/packet-wire.ts";
import { reserved, resultSize, unfitResult, type ContextFit } from "../packet/ContextFit.ts";

// {§exec-stream} — structured JSON outputs (`application/json` and `*/*+json`) carry their root envelope
// and top-ranked items at the head; command and plain-text streams carry diagnostics at the tail (#1734).
const execClosePreviewDirection = (mimetype: string): "head" | "tail" => {
    const essence = mimetype.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    return essence === "application/json" || essence.endsWith("+json") ? "head" : "tail";
};

export default class TurnMaterialization {
    readonly #db: Db;
    readonly #weighContent: (text: string) => number;
    readonly #mimetypes: Mimetypes;

    constructor({ db, weighContent, mimetypes }: {
        db: Db;
        weighContent: (text: string) => number;
        mimetypes: Mimetypes;
    }) {
        this.#db = db;
        this.#weighContent = weighContent;
        this.#mimetypes = mimetypes;
    }

    async materializeEnvironmentDeltas(args: {
        workspaceId: number; sessionId: number; loopId: number; turnId: number; fromSequence: number;
        // {§tokenomics} — unasked passive-stream observations land whole when they fit, else born-folded with `attrs.unfit`.
        fit?: ContextFit;
    }): Promise<number[]> {
        const { workspaceId, sessionId, loopId, turnId, fromSequence, fit } = args;
        const rows = await this.#db.engine_pull_ambient_events.all<{
            cursor: number;
            boundary: number;
            event_id: number | null;
            source_record_id: number | null;
            producer_session_id: number | null;
            producer_session_name: string | null;
            kind: "activity" | "loop_termination" | "reply" | null;
            source: string | null;
            at: string | null;
            op: string | null;
            signal: string | null;
            scheme: string | null;
            username: string | null;
            password: string | null;
            hostname: string | null;
            port: number | null;
            pathname: string | null;
            query: string | null;
            fragment: string | null;
            line_marker: string | null;
            tx: string | null;
            mimetype_tx: string | null;
            rx: string | null;
            mimetype_rx: string | null;
            state: "resolved" | "failed" | "cancelled" | null;
            outcome: string | null;
            attrs: string | null;
            status_rx: number | null;
            terminated_by: string | null;
        }>({ workspace_id: workspaceId, session_id: sessionId });
        const window = rows[0];
        if (window === undefined) throw new Error(`ambient pull: session ${sessionId} has no observation window`);

        // {§stream} {§env-delta} — discover pre-existing passive streams (`ae.id <= cursor`) not yet
        // observed by this session and not already superseded by a newer event in `(cursor, boundary]`.
        const baselineRows: typeof rows = window.cursor > 0
            ? (await this.#db.passive_stream_unobserved_baseline.all<{
                event_id: number;
                source_record_id: number;
                producer_session_id: number;
                producer_session_name: string | null;
                source: string | null;
                at: string;
                scheme: string | null;
                hostname: string | null;
                pathname: string | null;
                fragment: string | null;
                rx: string;
                attrs: string;
            }>({
                workspace_id: workspaceId,
                session_id: sessionId,
                cursor: window.cursor,
                boundary: window.boundary,
            })).map((b) => ({
                cursor: window.cursor,
                boundary: window.boundary,
                event_id: b.event_id,
                source_record_id: b.source_record_id,
                producer_session_id: b.producer_session_id,
                producer_session_name: b.producer_session_name,
                kind: "activity",
                source: b.source,
                at: b.at,
                op: "edit",
                signal: null,
                scheme: b.scheme,
                username: null,
                password: null,
                hostname: b.hostname,
                port: null,
                pathname: b.pathname,
                query: null,
                fragment: b.fragment,
                line_marker: null,
                tx: "",
                mimetype_tx: "text/plain",
                rx: b.rx,
                mimetype_rx: "application/json",
                state: "resolved",
                outcome: null,
                attrs: b.attrs,
                status_rx: 200,
                terminated_by: null,
            }))
            : [];

        // {§env-delta} Coalesce multiple passive-stream epochs for the same channel within `(cursor, boundary]`
        // into one delta carrying `first.before -> latest.after` and anchored to the latest `event_id`.
        const coalescedRows: typeof rows = [...baselineRows];
        const passiveIndexByKey = new Map<string, number>();
        for (const [idx, b] of baselineRows.entries()) {
            const key = `${b.scheme ?? ""}:${b.hostname ?? ""}:${b.pathname ?? ""}:${b.fragment ?? ""}`;
            passiveIndexByKey.set(key, idx);
        }
        for (const row of rows) {
            if (row.event_id === null || row.attrs === null) {
                coalescedRows.push(row);
                continue;
            }
            const parsedAttrs: unknown = JSON.parse(row.attrs);
            if (!isRecord(parsedAttrs) || parsedAttrs.kind !== "passive_stream") {
                coalescedRows.push(row);
                continue;
            }
            const key = `${row.scheme ?? ""}:${row.hostname ?? ""}:${row.pathname ?? ""}:${row.fragment ?? ""}`;
            const priorIdx = passiveIndexByKey.get(key);
            if (priorIdx === undefined) {
                passiveIndexByKey.set(key, coalescedRows.length);
                coalescedRows.push(row);
                continue;
            }
            const prior = coalescedRows[priorIdx];
            let mergedRx = row.rx;
            if (prior.rx !== null && row.rx !== null) {
                const priorParsed: unknown = JSON.parse(prior.rx);
                const latestParsed: unknown = JSON.parse(row.rx);
                if (
                    isRecord(priorParsed) && isRecord(priorParsed.receipt)
                    && isRecord(latestParsed) && isRecord(latestParsed.receipt) && isRecord(latestParsed.receipt.effect)
                    && typeof priorParsed.receipt.before === "number"
                    && typeof latestParsed.receipt.after === "number"
                ) {
                    const before = priorParsed.receipt.before;
                    const after = latestParsed.receipt.after;
                    const wasReplace = latestParsed.receipt.effect.requested === "1,-1" || after < before;
                    const effect = wasReplace
                        ? {
                            requested: "1,-1",
                            source: before === 0 ? "1,0" : `1,${before}`,
                            result: after === 0 ? "1,0" : `1,${after}`,
                            removed: before,
                            inserted: after,
                            context: "",
                        }
                        : {
                            requested: "-1",
                            source: before === 0 ? "1,0" : `${before + 1},${before}`,
                            result: after === before
                                ? `${after + 1},${after}`
                                : after === before + 1
                                    ? String(after)
                                    : `${before + 1},${after}`,
                            removed: 0,
                            inserted: Math.max(0, after - before),
                            context: "",
                        };
                    mergedRx = JSON.stringify({
                        ...latestParsed,
                        receipt: {
                            ...latestParsed.receipt,
                            before,
                            after,
                            effect,
                        },
                    });
                }
            }
            coalescedRows[priorIdx] = { ...prior, event_id: null };
            passiveIndexByKey.set(key, coalescedRows.length);
            coalescedRows.push({ ...row, rx: mergedRx });
        }

        const entryIds: number[] = [];
        for (const r of coalescedRows) {
            if (r.event_id === null || r.producer_session_id === null || r.kind === null
                || r.at === null || r.op === null || r.tx === null || r.mimetype_tx === null
                || r.rx === null || r.mimetype_rx === null || r.status_rx === null || r.state === null) continue;
            const parsedAttrs = JSON.parse(r.attrs ?? "{}") as unknown;
            if (!isRecord(parsedAttrs)) {
                throw new TypeError(`ambient event ${r.event_id} attrs must be an object`);
            }
            const isPassiveStream = parsedAttrs.kind === "passive_stream";
            if (!isPassiveStream && r.producer_session_name === null) continue;
            const termination = r.kind === "loop_termination";
            const terminal = termination
                // {§db-migrations}: the ambient event's CHECK holds a termination's body as a JSON object with its status.
                ? Results.fromRow(r.rx)
                : null;
            if (terminal !== null && terminal.status !== r.status_rx) {
                throw new Error(`ambient loop-termination event ${r.event_id} status ${r.status_rx} does not match its terminal result status ${terminal.status}`);
            }
            // {§emission-history}: a producer's content ordinal belongs to the producer's emission, never the observer's turn.
            const { emissionIndex: _producerEmissionIndex, ...inherited } = parsedAttrs;
            const effectiveSource = isPassiveStream && typeof r.source === "string" && r.source.length > 0
                ? r.source
                : SessionControlAddress.render(r.producer_session_name!);

            if (isPassiveStream) {
                const entryId = r.source_record_id;
                if (entryId === null) continue;
                const ch = await this.#db.passive_stream_channel_for_delta.get<{
                    default_channel: string;
                    channel: string;
                    segmented: 0 | 1;
                    first_line: number;
                    lines: number;
                    retained_bytes: number;
                    mimetype: string;
                    state: string;
                }>({
                    workspace_id: workspaceId,
                    entry_id: entryId,
                    fragment: r.fragment,
                });
                if (ch === undefined || ch.segmented !== 1) continue;
                const parsedRx = JSON.parse(r.rx) as unknown;
                const receipt = isRecord(parsedRx) && isRecord(parsedRx.receipt) ? parsedRx.receipt : null;
                const receiptBefore = typeof receipt?.before === "number" ? receipt.before : 0;
                const receiptAfter = typeof receipt?.after === "number" ? receipt.after : undefined;
                const wasReplace = isRecord(receipt?.effect)
                    && (receipt.effect.requested === "1,-1" || (receiptAfter !== undefined && receiptAfter < receiptBefore));

                const priorRow = await this.#db.passive_stream_last_observed_line.get<{ stream_line: number | null }>({
                    session_id: sessionId,
                    entry_id: entryId,
                    channel: ch.channel,
                });
                const priorStreamLine = typeof priorRow?.stream_line === "number" && priorRow.stream_line > 0
                    ? priorRow.stream_line
                    : 0;
                const currentTotal = ChannelSegments.monotonicExtent(ch.first_line, ch.lines);
                const targetAfter = receiptAfter !== undefined ? Math.min(currentTotal, receiptAfter) : currentTotal;
                if (!wasReplace && (targetAfter <= priorStreamLine || targetAfter === 0)) continue;

                const visibleFragment = ch.channel === ch.default_channel ? null : ch.channel;
                const page = await ChannelSegments.readSlice(this.#db, {
                    entryId,
                    channel: ch.channel,
                    firstLine: ch.first_line,
                    lines: ch.lines,
                    mimetype: ch.mimetype,
                    lineMarker: null,
                    previewDirection: "tail",
                    ...(wasReplace || priorStreamLine === 0 ? {} : { minLine: priorStreamLine + 1 }),
                    ...(targetAfter < currentTotal ? { maxLine: targetAfter } : {}),
                });
                const whole = Results.assert({
                    status: page.status === 204 ? 204 : 200,
                    content: page.content ?? "",
                    mimetype: page.mimetype,
                    ...(page.startLine === undefined || page.startLine === null ? {} : { startLine: page.startLine }),
                    ...(page.range === undefined ? {} : { range: page.range }),
                    ...(page.range !== undefined || page.region === undefined ? {} : { region: page.region }),
                });
                const wholeRx = JSON.stringify(whole);
                const sequence = fromSequence + entryIds.length;
                const baseAttrs: Record<string, unknown> = {
                    ...inherited,
                    kind: "passive_stream",
                    entryId,
                    channel: ch.channel,
                    streamLine: targetAfter,
                };
                const unfit = await this.#unfit(workspaceId, loopId, turnId, fit, whole.content, (seqs) => ({
                    id: null,
                    loop_seq: seqs.loop_seq,
                    turn_seq: seqs.turn_seq,
                    sequence,
                    origin: "_plurnk",
                    op: "read",
                    signal: null,
                    scheme: r.scheme,
                    username: r.username,
                    password: r.password,
                    hostname: r.hostname,
                    port: r.port,
                    pathname: r.pathname,
                    query: r.query,
                    fragment: visibleFragment,
                    status_rx: whole.status,
                    rx: wholeRx,
                    mimetype_rx: "application/json",
                    tx: "",
                    mimetype_tx: "text/plain",
                    initial_folded: LogVisibility.serialize(LogVisibility.OPEN),
                    folded: LogVisibility.serialize(LogVisibility.OPEN),
                    source: effectiveSource,
                    attrs: JSON.stringify(baseAttrs),
                    producer: "_plurnk",
                }));
                const passiveAttrsObject = unfit === null
                    ? baseAttrs
                    : { ...baseAttrs, unfit: { lines: unfit.facts.lines, tokens: unfit.tokens } };
                const passiveAttrs = JSON.stringify(passiveAttrsObject);
                const inserted = await this.#db.engine_insert_ambient_delta.get<{ id: number }>({
                    session_id: sessionId,
                    loop_id: loopId,
                    turn_id: turnId,
                    sequence,
                    at: r.at,
                    event_id: r.event_id,
                    source: effectiveSource,
                    op: "read",
                    signal: null,
                    scheme: r.scheme,
                    username: r.username,
                    password: r.password,
                    hostname: r.hostname,
                    port: r.port,
                    pathname: r.pathname,
                    query: r.query,
                    fragment: visibleFragment,
                    line_marker: null,
                    tx: "",
                    mimetype_tx: "text/plain",
                    rx: wholeRx,
                    mimetype_rx: "application/json",
                    status: whole.status,
                    weight: LogBody.weight({
                        op: "read",
                        attrs: passiveAttrsObject,
                        tx: "",
                        rx: wholeRx,
                        mimetypeTx: "text/plain",
                        mimetypeRx: "application/json",
                    }, this.#weighContent),
                    state: "resolved",
                    outcome: null,
                    folded: LogVisibility.serialize(unfit === null ? LogVisibility.OPEN : LogVisibility.FOLDED),
                    attrs: passiveAttrs,
                });
                const materialized = inserted ?? await this.#db.engine_ambient_delta_id.get<{ id: number }>({
                    session_id: sessionId,
                    event_id: r.event_id,
                });
                if (materialized === undefined) {
                    throw new Error(`ambient event ${r.event_id} has no observer log row after materialization`);
                }
                if (inserted !== undefined) entryIds.push(inserted.id);
                continue;
            }

            let attrs = JSON.stringify(inherited);
            let rx = r.rx;
            if (terminal !== null) {
                attrs = JSON.stringify({
                    ...inherited,
                    kind: "loop_termination",
                    ...(r.terminated_by === null ? {} : { terminatedBy: r.terminated_by }),
                });
                // {§message-completion} the row IS what the child said, at the child's own loop address.
                const sequence = Number(r.pathname?.slice(1) ?? "0");
                const outcome = r.hostname === null || !Number.isSafeInteger(sequence)
                    ? null
                    : await loopOutcome(this.#db, workspaceId, r.hostname, sequence);
                const resource = outcome?.resource ?? `ops://${r.hostname}${r.pathname}`;
                rx = JSON.stringify(await ReadProjector.project({
                    statement: { op: "read", target: null, lineMarker: null, matcher: null, headers: null,
                        body: null, aside: null, position: { line: 1, column: 1 } },
                    manifest: TurnSource.manifestFor("ops"), publishesLineAnchors: false,
                    target: resource, identity: resource, mimetypes: this.#mimetypes,
                    representation: TerminalResult.representation(outcome?.result ?? terminal, resource, r.terminated_by),
                }));
            }
            const inserted = await this.#db.engine_insert_ambient_delta.get<{ id: number }>({
                session_id: sessionId, loop_id: loopId, turn_id: turnId, sequence: fromSequence + entryIds.length,
                at: r.at,
                event_id: r.event_id,
                source: effectiveSource,
                op: r.op,
                signal: r.signal,
                scheme: r.scheme,
                username: r.username,
                password: r.password,
                hostname: r.hostname,
                port: r.port,
                pathname: r.pathname,
                query: r.query,
                fragment: r.fragment,
                line_marker: r.line_marker,
                tx: r.tx,
                mimetype_tx: r.mimetype_tx,
                rx,
                mimetype_rx: r.mimetype_rx,
                status: r.status_rx,
                weight: LogBody.weight({
                    op: r.op,
                    attrs,
                    tx: r.tx,
                    rx,
                    mimetypeTx: r.mimetype_tx,
                    mimetypeRx: r.mimetype_rx,
                }, this.#weighContent),
                state: r.state,
                outcome: r.outcome,
                folded: LogVisibility.serialize(terminal !== null || r.kind === "reply" ? LogVisibility.OPEN : LogVisibility.FOLDED),
                attrs,
            });
            const materialized = inserted ?? await this.#db.engine_ambient_delta_id.get<{ id: number }>({
                session_id: sessionId,
                event_id: r.event_id,
            });
            if (materialized === undefined) throw new Error(`ambient event ${r.event_id} has no observer log row after materialization`);
            if (inserted !== undefined) entryIds.push(inserted.id);
        }
        await this.#db.engine_advance_ambient_cursor.get({
            workspace_id: workspaceId,
            session_id: sessionId,
            cursor: window.cursor,
            boundary: window.boundary,
        });
        return entryIds;
    }


    async materializeStreamDeltas(args: {
        workspaceId: number; sessionId: number; loopId: number; turnId: number; fromSequence: number;
        // {§tokenomics} — a closed stream's result is one the model asked for: whole when it fits, else its size.
        fit?: ContextFit;
    }): Promise<number[]> {
        const { workspaceId, sessionId, loopId, turnId, fromSequence, fit } = args;
        const channels = await this.#db.engine_session_stream_channels.all<{
            subscription_id: number; entry_id: number; publication_id: number; published_end: number;
            runtime: string; authority: string; coord: string; channel: string;
            segmented: 0 | 1; first_line: number; lines: number; retained_bytes: number; content: string;
            mimetype: string; state: string; producer_result: string | null; published_channel: string | null;
            default_channel: string;
        }>({ session_id: sessionId });
        const entryIds: number[] = [];
        // {§exec-stream} — a concluded stream lands one row per channel that has content; an empty
        // sibling channel is a fact on that row (`channels`), never a row of its own, and only a
        // stream that printed nothing at all lands one bodyless row on its default channel.
        const closedBySubscription = new Map<number, typeof channels>();
        for (const ch of channels) {
            if (ch.state !== "closed" && ch.state !== "errored") continue;
            const group = closedBySubscription.get(ch.subscription_id) ?? [];
            group.push(ch);
            closedBySubscription.set(ch.subscription_id, group);
        }
        const hasChannelContent = (ch: (typeof channels)[number]): boolean =>
            ch.segmented === 1 ? ch.retained_bytes > 0 : ch.content.length > 0;
        const channelEndOffset = (ch: (typeof channels)[number]): number =>
            ch.segmented === 1 ? ch.retained_bytes : ch.content.length;
        const skipped = new Set<number>();
        const siblings = new Map<number, Record<string, number>>();
        for (const group of closedBySubscription.values()) {
            const withContent = group.filter(hasChannelContent);
            const kept = withContent.length > 0 ? withContent : group.filter((ch) => ch.channel === ch.default_channel).slice(0, 1);
            if (kept.length === 0) kept.push(group[0]);
            for (const ch of group) {
                if (kept.includes(ch)) continue;
                skipped.add(ch.publication_id);
                await this.#db.engine_mark_publication_terminal.run({
                    publication_id: ch.publication_id,
                    published_end: Math.max(ch.published_end, channelEndOffset(ch)),
                });
            }
            const empties = Object.fromEntries(group.filter((ch) => !kept.includes(ch)).map((ch) => [`#${ch.channel}`, 0]));
            for (const ch of kept) siblings.set(ch.publication_id, empties);
        }
        // {§tokenomics} — the rows this pass lands, known before the first one is measured.
        const landing = channels.filter((ch) => (ch.state === "closed" || ch.state === "errored")
            && ch.producer_result !== null && !skipped.has(ch.publication_id));
        // {§exec-stream} — a failed execution is one failure: its status and Problem ride its
        // default channel's row when that landed, else its first; its other rows are plain reads.
        const failureRow = new Map<number, number>();
        for (const ch of landing) {
            if (!failureRow.has(ch.subscription_id) || ch.channel === ch.default_channel) failureRow.set(ch.subscription_id, ch.publication_id);
        }
        for (const [index, ch] of landing.entries()) {
            // Default channels are an implementation detail. Preserve the
            // channel internally on the entry/subscription, but present the
            // ordinary address to the model; only an explicitly non-default
            // channel earns a fragment in the log.
            const visibleFragment = ch.published_channel !== null
                && ch.channel === ch.default_channel
                ? null
                : ch.channel;
            const targetParts = authorityParts(ch.authority);
            // {§exec-stream} — nothing publishes while a stream is active: the Open Work streams
            // list reports its size and growth ({§child-orientation}); the model READs any
            // range it wants. At close, ONE foisted READ of the leading JSON or trailing stream preview page
            // ({§packet}, {§exec-stream}), whole when it fits the budget and
            // otherwise its size ({§tokenomics}) — with the extent, the terminal status and Problem,
            // initially visible.
            // {§exec-stream} — the terminal result lands in a separate write after
            // the executor closes the channel (#818); `landing` holds only channels that have one.
            // {§db-migrations}: a stored result is chapter 5's; it is parsed, not re-asserted.
            const produced = Results.fromRow(ch.producer_result!);
            const { problem: _problem, env: _env, ...facts } = produced;
            const isPrimary = failureRow.get(ch.subscription_id) === ch.publication_id;
            const terminal: SchemeResult = isPrimary
                ? produced
                : produced.status < 400
                    ? { ...facts, status: produced.status }
                    : { ...facts, status: 200 };
            const sequence = fromSequence + entryIds.length;
            const previewDirection = execClosePreviewDirection(ch.mimetype);
            const page = ch.segmented === 1
                ? await ChannelSegments.readSlice(this.#db, {
                    entryId: ch.entry_id,
                    channel: ch.channel,
                    firstLine: ch.first_line,
                    lines: ch.lines,
                    mimetype: ch.mimetype,
                    lineMarker: null,
                    previewDirection,
                })
                : await ReadResolve.resolve({ content: ch.content, mimetype: ch.mimetype, lineMarker: null, previewDirection });
            const emptySiblings = siblings.get(ch.publication_id) ?? {};
            const whole = Results.assert({
                ...terminal,
                terminal: true,
                ...(terminal.problem === undefined ? {} : { problem: { ...terminal.problem } }),
                content: page.content ?? "",
                mimetype: page.mimetype,
                ...(Object.keys(emptySiblings).length === 0 ? {} : { channels: emptySiblings }),
                ...(page.startLine === undefined || page.startLine === null ? {} : { startLine: page.startLine }),
                ...(page.range === undefined ? {} : { range: page.range }),
                ...(page.range !== undefined || page.region === undefined ? {} : { region: page.region }),
            });
            const endOffset = Math.max(ch.published_end, channelEndOffset(ch));
            const streamRow = (rendered: SchemeResult): StoredLogRow => ({
                id: null, loop_seq: 0, turn_seq: 0, sequence, origin: "_plurnk", op: "read", signal: null,
                scheme: ch.runtime, username: null, password: null, hostname: targetParts.hostname, port: targetParts.port,
                pathname: ch.coord, query: null, fragment: visibleFragment,
                status_rx: rendered.status, rx: JSON.stringify(rendered), mimetype_rx: "application/json",
                tx: "", mimetype_tx: "text/plain",
                initial_folded: LogVisibility.serialize(LogVisibility.OPEN), folded: LogVisibility.serialize(LogVisibility.OPEN),
                source: null, attrs: JSON.stringify({ streamEnd: endOffset }), producer: "_plurnk",
            });
            const unfit = await this.#unfit(workspaceId, loopId, turnId, fit === undefined ? undefined : reserved(fit, landing.length - index - 1), whole.content, () => streamRow(whole));
            // {§tokenomics} — too large for the remaining budget: the terminal's own status and Problem stay
            // when the stream failed; a clean close becomes the 413 receipt. The output remains at the stream.
            const result = unfit === null ? whole : Results.assert(terminal.status >= 400 && terminal.problem !== undefined
                ? { ...whole, content: "", problem: { ...terminal.problem, ...unfit.facts } }
                : unfitResult({
                    terminal: true, mimetype: page.mimetype,
                    ...(Array.isArray(terminal.env) && terminal.env.length > 0 ? { env: terminal.env } : {}),
                    ...(Object.keys(emptySiblings).length === 0 ? {} : { channels: emptySiblings }),
                    ...(page.range === undefined ? {} : { range: page.range }),
                }, resultSize(page), unfit.tokens, unfit.remaining));
            if (result.problem !== undefined && result.problem.instance === undefined) {
                const seqs = await this.#db.engine_loop_turn_seqs.get<{ loop_seq: number; turn_seq: number }>({
                    loop_id: loopId,
                    turn_id: turnId,
                });
                if (seqs === undefined) throw new Error(`stream delta has no log coordinate for loop=${loopId} turn=${turnId}`);
                Results.attachInstance(result, `log:///${seqs.loop_seq}/${seqs.turn_seq}/${sequence}/read`);
            }
            const rx = JSON.stringify(result);
            const inserted = await this.#db.engine_insert_stream_delta.get<{ id: number }>({
                session_id: sessionId, loop_id: loopId, turn_id: turnId, sequence,
                subscription_publication_id: ch.publication_id,
                scheme: ch.runtime, hostname: targetParts.hostname, port: targetParts.port,
                pathname: ch.coord, fragment: visibleFragment,
                rx,
                weight: LogBody.weight({
                    op: "read",
                    attrs: {},
                    tx: "",
                    rx,
                    mimetypeTx: "text/plain",
                    mimetypeRx: "application/json",
                }, this.#weighContent),
                status: result.status,
                attrs: JSON.stringify({ streamEnd: endOffset }),
                folded: LogVisibility.serialize(LogVisibility.OPEN), // {§exec-stream} — the conclusion is initially visible
            });
            if (inserted === undefined) throw new Error(`stream publication ${ch.publication_id} produced no log row`);
            entryIds.push(inserted.id);
        }
        return entryIds;
    }


    // {§tokenomics} — whether one row to be landed fits the remaining budget: null when it fits or no
    // budget exists; otherwise its tokens, the remaining budget, and the facts a receipt names.
    async #unfit(
        workspaceId: number,
        loopId: number,
        turnId: number,
        fit: ContextFit | undefined,
        content: string | null | undefined,
        row: (seqs: { loop_seq: number; turn_seq: number }) => StoredLogRow,
    ): Promise<{ tokens: number; remaining: number; facts: Record<string, number> } | null> {
        if (fit === undefined || typeof content !== "string" || content.length === 0) return null;
        const remaining = await fit.remaining();
        if (remaining === null) return null;
        const seqs = await this.#db.engine_loop_turn_seqs.get<{ loop_seq: number; turn_seq: number }>({ loop_id: loopId, turn_id: turnId });
        if (seqs === undefined) throw new Error(`TurnMaterialization: loop_turn_seqs returned no row for loop=${loopId} turn=${turnId}`);
        const workspace = await this.#db.envelope_get_workspace.get<{ project_root: string | null }>({ id: workspaceId });
        const built = row(seqs);
        const tokens = PacketWire.rowTokens(
            PacketWire.entryView({ ...built, loop_seq: seqs.loop_seq, turn_seq: seqs.turn_seq }),
            this.#weighContent,
            { projectRoot: workspace?.project_root ?? null },
        );
        if (tokens <= remaining) return null;
        return { tokens, remaining, facts: { lines: TextCoordinates.logicalLines(content).length, tokens, remaining } };
    }

    // {§env-delta} {§file-snapshot-revision}
    // — record project-file divergence once through the reserved actor.
    async logFsFictions(
        workspaceId: number,
        divergences: FsDivergence[],
        gitStatus: GitStatusSnapshot | null,
    ): Promise<void> {
        if (divergences.length === 0) return;
        const gitByPath = new Map(gitStatus?.files.map(({ path, status }) => [path, status] as const) ?? []);
        const sessionId = await RuntimeSession.ensure(this.#db, workspaceId);
        const loop = await AdministrativeLoop.open(this.#db, sessionId);
        const turn = await Turn.open(this.#db, { loopId: loop.id, producer: "_plurnk", kind: "operation" });
        let turnOpen = true;
        try {
            let sequence = 1;
            for (const d of divergences) {
                const span = editedSpan(d.before, d.after);
                const rx = JSON.stringify({ status: 200, entryId: d.entryId, channel: d.channel, span });
                const attrs = gitByPath.has(d.pathname)
                    ? JSON.stringify({ git: gitByPath.get(d.pathname) })
                    : "{}";
                await this.#db.engine_insert_log_entry.get({
                    session_id: sessionId, loop_id: loop.id, turn_id: turn.id, sequence: sequence++,
                    origin: "_plurnk", source: "file", model_call_id: null,
                    op: "edit", signal: null,
                    // Match Dispatcher.#extractTarget: a bare file address has NULL scheme
                    // only in log target metadata; its entry identity remains `file`.
                    scheme: null, username: null, password: null, hostname: null, port: null,
                    pathname: d.pathname, query: null, fragment: null, lineMarker: null,
                    tx: "", mimetype_tx: "text/plain",
                    rx, mimetype_rx: "application/json",
                    status_rx: 200,
                    weight: LogBody.weight({
                        op: "edit",
                        attrs,
                        tx: "",
                        rx,
                        mimetypeTx: "text/plain",
                        mimetypeRx: "application/json",
                    }, this.#weighContent),
                    state: "resolved", outcome: null,
                    attrs,
                    initial_folded: LogVisibility.serialize(LogVisibility.OPEN),
                });
            }
            await Turn.complete(this.#db, turn.id, 200);
            turnOpen = false;
            const closed = await new LoopLifecycle(this.#db).finish(loop.id, { status: 200 });
            if (closed === null) throw new Error(`logFsFictions: narration loop ${loop.id} was not open at completion`);
        } catch (cause) {
            const settlementFailures: unknown[] = [];
            const failure = Results.failure(
                "engine:filesystem-narration",
                "narration-failed",
                500,
                "Filesystem divergence narration failed before its operation turn settled.",
                {},
                { stage: "filesystem-narration", retryable: false },
            );
            if (turnOpen) {
                try { await Turn.complete(this.#db, turn.id, failure.status); }
                catch (turnCause) { settlementFailures.push(turnCause); }
            }
            try { await new LoopLifecycle(this.#db).finish(loop.id, failure); }
            catch (loopCause) { settlementFailures.push(loopCause); }
            if (settlementFailures.length > 0) {
                throw new AggregateError([cause, ...settlementFailures], `filesystem narration ${turn.id} failed to settle`);
            }
            throw cause;
        }
    }



    // {§message-arrival} — an arrival is an inbound SEND row: the sender's statement as the row's
    // sent side, published by the harness (origin `_plurnk`) with the causal `source` when another
    // actor caused it ({§message-arrival}). `attrs.kind = "message"` tells it from the
    // engine's other harness-published SEND rows: observed activity and addressed replies.
    async writeArrivalLog({
        workspaceId,
        sessionId,
        loopId,
        turnId,
        sequence,
        body,
        source,
        resource,
        deliveryKind,
        actor,
        outputSchema,
        selfAddressed = false,
        fit,
    }: {
        workspaceId: number;
        sessionId: number;
        loopId: number;
        turnId: number;
        sequence: number;
        body: string;
        source: string | null;
        resource: string;
        deliveryKind?: "message" | "event";
        actor?: ExteriorActorProfile;
        outputSchema?: JsonSchema;
        // {§message-arrival} the source is the transport's own name for this message, so it
        // tells the model nothing its address does not; clients still read it from the row.
        selfAddressed?: boolean;
        // {§tokenomics} — an arrival the model did not ask for lands whole when it fits, otherwise folded
        // with its size beside it: a fact, not an error; its body stays READable at the row.
        fit?: ContextFit;
    }): Promise<number> {
        const tx = JSON.stringify({ op: "send", aside: null, target: null, headers: null, attachments: null, lineMarker: null, matcher: null, body: { raw: body } });
        const rx = JSON.stringify({ status: 200, resource });
        let projectedOutputSchema: JsonSchema | string | undefined;
        if (outputSchema !== undefined) {
            const inlineCap = Knob.integer("PLURNK_SERVICE_TOOL_PARAM_CHARS", 0);
            const serialized = JSON.stringify(outputSchema);
            projectedOutputSchema = inlineCap > 0 && Array.from(serialized).length <= inlineCap
                ? outputSchema
                : `${resource}#schema`;
        }
        const baseAttrs: Record<string, unknown> = {
            kind: "message",
            ...(deliveryKind === "event" ? { event: true } : {}),
            ...(selfAddressed ? { selfAddressed: true } : {}),
            ...(actor !== undefined && !isDefaultExteriorActor(actor.id) ? { actor } : {}),
            ...(projectedOutputSchema === undefined ? {} : { outputSchema: projectedOutputSchema }),
        };
        const unfit = await this.#unfit(workspaceId, loopId, turnId, fit, body, (seqs) => ({
            id: null, loop_seq: seqs.loop_seq, turn_seq: seqs.turn_seq, sequence, origin: "_plurnk", op: "send", signal: null,
            scheme: null, username: null, password: null, hostname: null, port: null, pathname: null, query: null, fragment: null,
            status_rx: 200, rx, mimetype_rx: "application/json", tx, mimetype_tx: "application/json",
            initial_folded: LogVisibility.serialize(LogVisibility.OPEN), folded: LogVisibility.serialize(LogVisibility.OPEN),
            source, attrs: JSON.stringify(baseAttrs), producer: "model",
        }));
        const attrs = unfit === null ? baseAttrs : { ...baseAttrs, unfit: { lines: unfit.facts.lines, tokens: unfit.tokens } };
        const row = await this.#db.engine_insert_log_entry.get<{ id: number }>({
            session_id: sessionId,
            loop_id: loopId,
            turn_id: turnId,
            sequence,
            origin: "_plurnk",
            source,
            model_call_id: null,
            op: "send",
            signal: null,
            scheme: null,
            username: null,
            password: null,
            hostname: null,
            port: null,
            pathname: null,
            query: null,
            fragment: null,
            lineMarker: null,
            tx,
            mimetype_tx: "application/json",
            rx,
            mimetype_rx: "application/json",
            status_rx: 200,
            weight: LogBody.weight({
                op: "send",
                attrs,
                tx,
                rx,
                mimetypeTx: "application/json",
                mimetypeRx: "application/json",
            }, this.#weighContent),
            state: "resolved",
            outcome: null,
            attrs: JSON.stringify(attrs),
            initial_folded: LogVisibility.serialize(unfit === null ? LogVisibility.OPEN : LogVisibility.FOLDED),
        });
        if (row === undefined) throw new Error("TurnMaterialization.writeArrivalLog: INSERT ... RETURNING produced no row");
        return row.id;
    }

    // External API to feed a resolution into a pending proposal — the client-interface
    // seam, core-owned disposition, or the timeout watcher.
    // {§session-causal-admission}: release every stopped-world waiter before joining drains.
}
