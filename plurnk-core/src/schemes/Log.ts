import {
    isRecord,
    PathSyntax,
    type FindStatement,
    type KillStatement,
    type ParsedPath,
} from "@plurnk/plurnk-contracts";
import type { SchemeManifest, PlurnkSchemeContext } from "./scheme-types.ts";
import Matcher from "../content/matcher.ts";
import { emptyFindFields, projectFindResult } from "./_entry-find.ts";
import type { FindResult, Match, CatalogScope, FindProjectionResource } from "./_entry-find.ts";
import { CoreSchemeAdapterBase } from "./CoreSchemeServices.ts";
import type {
    CoreRepresentationProvider,
    CoreRepresentationResolution,
    CoreSchemeCallContext,
} from "./CoreSchemeServices.ts";
import Results, { type ProblemDetails, type SchemeResultBase } from "../sql/results.ts";
import LogBody from "../content/LogBody.ts";
import LogEntryProjection from "../content/LogEntryProjection.ts";
import LogVisibility, { type LogFoldRanges } from "../content/LogVisibility.ts";
import { TextCoordinates } from "@plurnk/plurnk-mimetypes/runtime";
import LineSelection from "../content/line-selection.ts";
import { contentWeight } from "../sql/content-weight.ts";
import EntryFts from "../content/_entry-fts.ts";
import EntryGraph from "../content/_entry-graph.ts";
import { resolveSearchCandidates, type SearchCandidateSet } from "../content/_search-candidate.ts";
import { pathFolderSummaries, pathScope, pathScopeMatches } from "./_path-scope.ts";
import type { CatalogChannel, CatalogDefaultChannel } from "./_entry-manifest.ts";
import type { SchemeHandler } from "@plurnk/plurnk-schemes";

type OpenFoldResult = SchemeResultBase & {
    matched?: number;
    retired?: number;
    trimmed?: number;
};
type LogCatalogMatch = [CatalogDefaultChannel, ...CatalogChannel[]];
type LogCoordinate = {
    loopSeq: number;
    turnSeq: number;
    sequence: number;
    op: string | null;
};
type CoordinateRow = {
    id: number;
    coordinate: string;
    origin: string;
    op: string | null;
    scheme?: string | null;
    attrs: string;
    tx: string;
};

export interface LogCurationPlan {
    readonly targets: readonly {
        readonly id: number;
        readonly activeBefore: 1;
        readonly activeAfter: 0 | 1;
        readonly foldedBefore: LogFoldRanges;
        readonly foldedAfter: LogFoldRanges;
    }[];
    readonly add: readonly string[];
    readonly remove: readonly string[];
}

export interface LogCurationOutcome {
    readonly result: OpenFoldResult;
    readonly plan: LogCurationPlan | null;
}

// log:///<loop_seq>/<turn_seq>/<sequence>[/<leaf>] — the trailing leaf is
// canonical model-facing identity derived from the row's projected operation
// or actionless durable type. Parsing accepts it (or omits it), but a supplied
// leaf must agree. Matching is case-insensitive: model operations and
// engine-minted selectors are lowercase.
const COORDINATE = /^(\d+)\/(\d+)\/(\d+)(?:\/([A-Za-z0-9_.+-]+))?$/;
// {§log-history-projection} — a log coordinate is a HIERARCHICAL PREFIX: `1` selects loop 1's rows,
// `1/2` turn 1/2's rows, `1/2/3` the one row. A full coordinate is always 3 parts, so a 1- or 2-part
// path is unambiguously a prefix — the trailing slash is OPTIONAL (`log:///1/2` ≡ `log:///1/2/`).
const PARTIAL_COORDINATE = /^\d+(?:\/\d+)?\/?$/;
const NUMERIC_INTERVAL_SEGMENT = /^\[(\d+)-(\d+)\]$/;

const numericCoordinateIntervalsValid = (pathname: string): boolean => pathname.split("/").every((segment) => {
    const interval = NUMERIC_INTERVAL_SEGMENT.exec(segment);
    return interval === null || BigInt(interval[1]) <= BigInt(interval[2]);
});

// {§log-kill-scope} — the working form the refusal of a target nothing can read shows; it names the
// shape and presumes nothing about what the author meant ({§diagnostic-observation}). A sweep that
// matches nothing stays the bare 204 ({§log-history-projection}): no text rides the packet for it.
const LOG_TARGET_SHAPE = "Use log:///<loop>/<turn>/<seq> or a log:/// prefix or glob.";

// {§log-kill-scope} — a `|` between KILL targets lists them; each piece may be written bare or
// as a full `log:///` address. The card teaches the brace set; the list is tolerated, never taught.
const splitLogTargets = (pathname: string): string[] | null => pathname.includes("|")
    ? pathname.split("|").map((piece) => piece.replace(/^log:\/\/\//u, "").replace(/^\//u, ""))
    : null;

// {§log-kill-scope} — the near-miss shapes the target reader accepts, each read as the one
// target it can only have meant, so that a miss by shape costs no turn and no text: a bracketed single
// positive integer or comma list in a numeric slot is that coordinate or set; a non-numeric literal in
// a numeric slot, after at least one numeric slot, is the leaf with the missing slots `*`; `*` segments
// between the sequence and the leaf select nothing a coordinate could hold and are dropped. Idempotent;
// the folder idiom and everything numeric pass through untouched.
const NUMERIC_SLOT = /^(?:\d+|\*|\*\*|\[\d+-\d+\]|\{[\d,]+\})$/u;
const BRACKET_SINGLE = /^\[([1-9]\d*)\]$/u;
const BRACKET_LIST = /^\[(\d+(?:,\d+)+)\]$/u;
const BRACE_SINGLE = /^\{([A-Za-z0-9_-]+)\}$/u;
const BRACKET_OP_SINGLE = /^\[([A-Za-z][A-Za-z0-9_-]+)\]$/u;
const BRACKET_OP_LIST = /^\[([A-Za-z][A-Za-z0-9_-]*(?:,[A-Za-z][A-Za-z0-9_-]*)+)\]$/u;
const normalizeLogTarget = (pathname: string): string => {
    if (pathname === "" || pathname.endsWith("/")) return pathname;
    const segments = pathname.split("/").map((segment) => {
        const braceSingle = BRACE_SINGLE.exec(segment);
        if (braceSingle !== null) return braceSingle[1];
        const opSingle = BRACKET_OP_SINGLE.exec(segment);
        if (opSingle !== null) return opSingle[1];
        const opList = BRACKET_OP_LIST.exec(segment);
        if (opList !== null) return `{${opList[1]}}`;
        return segment;
    });
    for (let slot = 0; slot < Math.min(3, segments.length); slot++) {
        const single = BRACKET_SINGLE.exec(segments[slot]);
        if (single !== null) {
            segments[slot] = single[1];
            continue;
        }
        const list = BRACKET_LIST.exec(segments[slot]);
        if (list !== null) segments[slot] = `{${list[1]}}`;
    }
    const leafAt = segments.findIndex((segment, slot) => slot < 3 && !NUMERIC_SLOT.test(segment));
    if (leafAt >= 1 && leafAt === segments.length - 1) {
        const leaf = segments.pop()!;
        while (segments.length < 3) segments.push("*");
        segments.push(leaf);
    }
    while (segments.length > 4 && segments[3] === "*") segments.splice(3, 1);
    return segments.join("/");
};

// A log target pathname → the coordinate GLOB it scopes ({§log-history-projection}): a partial
// coordinate (`1`, `1/2`, with or without slash) is a prefix over its descendants; a trailing
// slash is the folder idiom; a full coordinate/glob passes through. null = malformed.
const coordinateGlob = (pathname: string): string | null => {
    if (!numericCoordinateIntervalsValid(pathname)) return null;
    if (pathname === "" ) return "**";
    if (pathname.endsWith("/")) return `${pathname}**`;
    if (PARTIAL_COORDINATE.test(pathname)) return `${pathname}/**`;
    if (parseCoordinate(pathname) !== null || PathSyntax.hasGlob(pathname)) return pathname;
    return null;
};

const parseCoordinate = (pathname: string): LogCoordinate | null => {
    const match = COORDINATE.exec(pathname);
    if (match === null) return null;
    return {
        loopSeq: Number(match[1]),
        turnSeq: Number(match[2]),
        sequence: Number(match[3]),
        op: match[4] ?? null,
    };
};

// {§log-history-projection} Numeric intervals are a property of the log's
// three decimal coordinate slots, not a redefinition of resource-path globs.
// Substitute only candidate coordinate values admitted by each interval, then
// let the shared path matcher retain ownership of every other glob construct.
const resolveNumericCoordinateIntervals = (pattern: string, coordinate: string): string | null => {
    const candidates = [...new Set(coordinate.split("/").slice(0, 3))];
    let impossible = false;
    const segments = pattern.split("/").map((segment) => {
        const interval = NUMERIC_INTERVAL_SEGMENT.exec(segment);
        if (interval === null) return segment;
        const start = BigInt(interval[1]);
        const end = BigInt(interval[2]);
        if (start > end) throw new RangeError(`Reversed log coordinate interval ${segment}`);
        const matches = candidates.filter((candidate) => {
            if (!/^\d+$/.test(candidate)) return false;
            const value = BigInt(candidate);
            return value >= start && value <= end;
        });
        if (matches.length === 0) {
            impossible = true;
            return segment;
        }
        return matches.length === 1 ? matches[0] : `{${matches.join(",")}}`;
    });
    return impossible ? null : segments.join("/");
};

// A rendered log path appends its leaf to the canonical loop/turn/item
// coordinate as identity. Selection honors both views: ordinary path globs map
// the three-level resource tree, while an explicit OP segment can still filter
// rows (`log:///**/READ`, `log:///**/attempt`).
const coordinateScopeMatches = (scope: ReturnType<typeof pathScope>, coordinate: string): boolean => {
    if (scope.kind !== "glob") {
        return pathScopeMatches(scope, coordinate) || pathScopeMatches(scope, LogEntryProjection.base(coordinate));
    }
    const resolved = resolveNumericCoordinateIntervals(scope.pattern, coordinate);
    if (resolved === null) return false;
    const candidateScope = resolved === scope.pattern ? scope : pathScope(resolved, false);
    return pathScopeMatches(candidateScope, coordinate)
        || pathScopeMatches(candidateScope, LogEntryProjection.base(coordinate));
};

const projectedCoordinateRows = <T extends Omit<CoordinateRow, "id"> & { id?: number }>(rows: readonly T[]): T[] => rows.map((row) => ({
    ...row,
    coordinate: LogEntryProjection.coordinate(row.coordinate, row),
}));

const coordinateCandidatePrefix = (prefix: string | null): string | null => prefix === null
    ? null
    : LogEntryProjection.base(prefix);

// {§log-history-projection} — a coordinate that names no row beside rows that exist names them: the turn's
// rows carrying the leaf written first, since the leaf is what the model asked for and the sequence
// its guess, then the row at that coordinate under its own leaf; else the turn's rows, else the
// loop's latest turn. Undefined when the loop holds nothing either (#1005).
const NEAR_MISS_LISTED = 6;
const nearMissRecovery = async (
    coord: LogCoordinate,
    ctx: { readonly db: PlurnkSchemeContext["db"]; readonly sessionId: number },
    maxLogEntryId: number | null,
): Promise<string | undefined> => {
    const under = async (prefix: string): Promise<CoordinateRow[]> => projectedCoordinateRows(await ctx.db.log_match_coordinates.all<CoordinateRow>({
        session_id: ctx.sessionId,
        scope_prefix: prefix,
        max_id: maxLogEntryId,
    }));
    const listed = (rows: readonly CoordinateRow[]): string => {
        const shown = rows.slice(0, NEAR_MISS_LISTED).map((row) => `\`log:///${row.coordinate}\``).join(", ");
        return rows.length > NEAR_MISS_LISTED ? `${shown} and ${rows.length - NEAR_MISS_LISTED} more` : shown;
    };
    const turn = `${coord.loopSeq}/${coord.turnSeq}`;
    const rows = await under(`${turn}/`);
    const here = rows.find((row) => LogEntryProjection.base(row.coordinate) === `${turn}/${coord.sequence}`);
    const retired = here === undefined
        ? await ctx.db.log_retired_by_coordinate.get<Pick<CoordinateRow, "id" | "origin" | "op" | "attrs" | "tx">>({
            session_id: ctx.sessionId,
            loop_seq: coord.loopSeq,
            turn_seq: coord.turnSeq,
            sequence: coord.sequence,
            max_id: maxLogEntryId,
        })
        : undefined;
    if (retired !== undefined && LogEntryProjection.accepts(coord.op, retired)) {
        return `The entry at log:///${turn}/${coord.sequence} (\`log:///${LogEntryProjection.coordinate(`${turn}/${coord.sequence}`, retired)}\`) is already retired.`;
    }
    const atCoordinate = here !== undefined
        ? `the entry at log:///${turn}/${coord.sequence} is \`log:///${here.coordinate}\``
        : retired !== undefined
            ? `the entry at log:///${turn}/${coord.sequence} (\`log:///${LogEntryProjection.coordinate(`${turn}/${coord.sequence}`, retired)}\`) is already retired`
            : null;
    const leaf = coord.op?.toLocaleLowerCase("en-US");
    const same = leaf === undefined ? [] : rows.filter((row) => row.coordinate.split("/")[3]?.toLocaleLowerCase("en-US") === leaf);
    if (same.length > 0) {
        const named = `Turn ${turn}'s ${coord.op} ${same.length === 1 ? "is" : "rows are"} ${listed(same)}`;
        return atCoordinate === null ? `${named}.` : `${named}; ${atCoordinate}.`;
    }
    if (atCoordinate !== null) return `${atCoordinate.charAt(0).toUpperCase()}${atCoordinate.slice(1)}.`;
    if (rows.length > 0) return `Turn ${turn} holds ${listed(rows)}.`;
    const loop = await under(`${coord.loopSeq}/`);
    if (loop.length === 0) return undefined;
    const latest = Math.max(...loop.map((row) => Number(row.coordinate.split("/")[1])));
    return `Turn ${turn} has no entries; loop ${coord.loopSeq}'s latest turn is ${coord.loopSeq}/${latest}.`;
};

// A row a log FIND selects: its coordinate and the facts its readable projection is built from.
type Candidate = {
    coordinate: string;
    origin: string;
    op: string | null;
    tx: string;
    mimetype_tx: string;
    rx: string;
    mimetype_rx: string;
    weight: number;
    deep_hash: string | null;
    attrs: string;
    folded: string;
};

// A candidate's readable projection, keyed by its coordinate.
type LogProjection = { key: string } & ReturnType<typeof LogBody.readable>;

// A row selected for curation, as the turn reads it: its body, its visibility and whether it is natively active.
type CurationTargetRow = {
    id: number;
    coordinate: string;
    turn_kind?: string;
    origin: string;
    op: string | null;
    scheme: string | null;
    hostname: string | null;
    pathname: string | null;
    tx: string;
    mimetype_tx: string;
    rx: string;
    mimetype_rx: string;
    attrs: string;
    folded: string;
    native_active: number;
};

export default class Log extends CoreSchemeAdapterBase implements CoreRepresentationProvider, Pick<SchemeHandler, "kill"> {
    static manifest: SchemeManifest = {
        name: "log",
        authority: "resource",
        // {§log-wire-format} — a settled file mutation's row offers its diff; structured done/bare rows offer `#json`.
        channels: { patch: "text/x-diff", json: "application/json" },
        defaultChannel: "",
        category: "logging",
        writableBy: ["_plurnk", "model"],
        volatile: false,
        modelVisible: true,
        folderScopes: true,
        lineAnchors: true,
        textEditScopes: true,
    };

    // {§connection-lifecycle} A client operation reads the log of the session its person acts for,
    // as that session reads it; acting for none, it addresses no log.
    static #reading(core: PlurnkSchemeContext): PlurnkSchemeContext | null {
        if (core.client === undefined) return core;
        return core.client.contextSessionId === null ? null : { ...core, sessionId: core.client.contextSessionId };
    }

    static #unaddressed(): SchemeResultBase {
        return Results.failure("scheme:log", "log-unaddressed", 404,
            "This client operation acts for no session, so log:/// names no log.",
            { content: null, mimetype: null, channel: null });
    }

    #addressFailure(target: ParsedPath | null) {
        if (target?.kind !== "url" || [target.hostname, target.username, target.password, target.port, target.query]
            .every((value) => value === null || value === "")) return null;
        return Results.failure("scheme:log", "coordinate-malformed", 400,
            "A log:/// address takes no authority.",
            { content: null, mimetype: null, channel: null },
            { recovery: "Use log:///<loop>/<turn>/<seq>.", retryable: false });
    }

    async resolveCoreRepresentation(
        target: ParsedPath | null,
        ctx: CoreSchemeCallContext,
    ): Promise<CoreRepresentationResolution> {
        const addressFailure = this.#addressFailure(target);
        if (addressFailure !== null) return { result: addressFailure };
        const core = Log.#reading(this.coreContext(ctx));
        if (core === null) return { result: Log.#unaddressed() };
        const { db, sessionId } = core;
        const failure = (
            code: string,
            status: number,
            detail: string,
            extensions: Readonly<Record<string, unknown>> = {},
        ): CoreRepresentationResolution => ({
            result: Results.failure(
                "scheme:log",
                code,
                status,
                detail,
                { content: null, mimetype: null, channel: null },
                extensions,
            ),
        });
        if (target === null) {
            return failure(
                "read-target-required",
                400,
                "read requires a log coordinate.",
                {
                    retryable: false,
                },
            );
        }
        const pathname = (target.kind === "url" ? target.pathname : target.raw).replace(/^\//, "");
        const coord = parseCoordinate(pathname);
        if (coord === null) {
            return failure(
                "coordinate-malformed",
                400,
                `The log coordinate '${pathname}' is malformed.`,
                {
                    target: pathname,
                    recovery: "Use log:///<loop>/<turn>/<seq>.",
                    retryable: false,
                },
            );
        }

        const row = await db.log_read_by_coordinate.get<{
            origin: string;
            op: string | null;
            scheme: string | null;
            pathname: string | null;
            status_rx: number;
            tx: string;
            mimetype_tx: string;
            rx: string;
            mimetype_rx: string;
            attrs: string;
            folded: string;
            patch: string | null;
        }>({ session_id: sessionId, loop_seq: coord.loopSeq, turn_seq: coord.turnSeq, sequence: coord.sequence });

        if (row === undefined || !LogEntryProjection.accepts(coord.op, row)) {
            if (row === undefined) {
                const purged = await db.log_retired_by_coordinate.get<Pick<CoordinateRow, "id" | "origin" | "op" | "attrs" | "tx"> & { payloads_purged_at: string | null }>({
                    session_id: sessionId,
                    loop_seq: coord.loopSeq,
                    turn_seq: coord.turnSeq,
                    sequence: coord.sequence,
                    max_id: null,
                });
                if (purged !== undefined && purged.payloads_purged_at !== null && LogEntryProjection.accepts(coord.op, purged)) {
                    return failure(
                        "payload-purged",
                        410,
                        `Log entry log:///${pathname} was retired and its payload has been purged.`,
                        { target: `log:///${pathname}`, purgedAt: purged.payloads_purged_at, retryable: false },
                    );
                }
            }
            const recovery = await nearMissRecovery(coord, { db, sessionId }, null);
            return failure("entry-not-found", 404, `No log entry exists at log:///${pathname}.`, {
                target: `log:///${pathname}`,
                ...(recovery === undefined ? {} : { recovery }),
            });
        }

        const { content: underlyingContent, mimetype: underlyingMimetype } = LogBody.resolve({
            op: row.op,
            attrs: row.attrs,
            tx: row.tx,
            rx: row.rx,
            mimetypeTx: row.mimetype_tx,
            mimetypeRx: row.mimetype_rx,
        });
        const trimmed = LogVisibility.parse(row.folded);
        const attrs: unknown = JSON.parse(row.attrs);
        const stream = isRecord(attrs) ? attrs.stream : undefined;
        const parsed: unknown = row.mimetype_rx === "application/json" ? JSON.parse(row.rx) : {};
        const result = isRecord(parsed) ? parsed : {};
        const mediaValue = result.image ?? result.document ?? result.audio;
        const media = isRecord(mediaValue) ? mediaValue : undefined;
        const attributes = {
            ...(typeof stream === "string" ? { stream } : {}),
            ...(typeof result.nativeContentHash === "string" && typeof media?.mimetype === "string"
                ? { nativeContentHash: result.nativeContentHash, sourceProjection: { mimetype: media.mimetype, facts: media } }
                : {}),
        };
        return {
            identity: `log:///${LogEntryProjection.coordinate(pathname, row)}`,
            ...(trimmed.length === 0 ? {} : { visibleLines: {
                "": LogVisibility.visibleLineOrdinals(trimmed, TextCoordinates.lineCount(underlyingContent)),
            } }),
            representation: {
                channels: {
                    "": {
                        content: underlyingContent,
                        mimetype: underlyingMimetype,
                        state: "static",
                    },
                    // {§log-wire-format} — a settled file mutation's diff, addressable as `#patch`; structured done/bare rows expose `#json`.
                    ...(row.patch === null ? {} : { patch: { content: row.patch, mimetype: "text/x-diff", state: "static" as const } }),
                    ...(Object.hasOwn(result, "data") && result.data !== undefined
                        ? { json: { content: JSON.stringify(result.data, null, 2), mimetype: "application/json", state: "static" as const } }
                        : {}),
                },
                // {§channel-selection} (#502) — an execution item's stream link rides as
                // representation data so the projector's channel miss can name the address the
                // model meant (`<runtime>:///<coord>/<runtime>#<channel>`); selection stays the projector's.
                attributes,
            },
        };
    }

    // {§find} — FIND over the session's log rows, on the SAME source-agnostic primitive
    // every entry scheme runs (Matcher.matchCandidates, {§find}): candidates are the
    // coordinate-scoped rows resolved by LogBody exactly as READ shows them, so every content
    // dialect works on log BY CONSTRUCTION and log FIND -> coordinate READ composes like any scheme.
    async find(statement: FindStatement, ctx: CoreSchemeCallContext): Promise<FindResult> {
        const failure = this.#addressFailure(statement.target);
        if (failure !== null) return { ...failure, ...emptyFindFields() };
        const core = Log.#reading(this.coreContext(ctx));
        if (core === null) return { ...Log.#unaddressed(), ...emptyFindFields() };
        return this.#find(statement, core, false, null);
    }

    async #find(
        statement: FindStatement,
        core: PlurnkSchemeContext,
        allowTargetless = false,
        maxLogEntryId: number | null = null,
    ): Promise<FindResult> {
        const { db, sessionId } = core;
        const found = await this.#findScope(statement, core, allowTargetless, maxLogEntryId);
        if ("status" in found) return found;
        const { scope, glob } = found;
        const selected = await Log.#selectLogCandidates(db, sessionId, scope, glob, maxLogEntryId);
        if ("status" in selected) return selected;
        const { candidateRows, rows } = selected;
        const candidateByCanonicalCoord = new Map(candidateRows.map((row) => [LogEntryProjection.base(row.coordinate), row] as const));
        const projectedByCoordinate = new Map(candidateRows.map((r) => [r.coordinate, {
            key: r.coordinate,
            ...LogBody.readable({
                op: r.op,
                attrs: r.attrs,
                tx: r.tx,
                rx: r.rx,
                mimetypeTx: r.mimetype_tx,
                mimetypeRx: r.mimetype_rx,
            }, LogVisibility.parse(r.folded)),
        }] as const));
        const projected = rows.map((row) => projectedByCoordinate.get(row.coordinate)!);
        const weigh = core.weigh ?? contentWeight;
        const settled = await Log.#settleIndexedCandidates(statement, core, rows, scope, maxLogEntryId);
        const matches = await Log.#selectLogMatches(statement, core, settled, projected, maxLogEntryId, scope);
        if ("status" in matches) return matches;
        return Log.#projectLogFind(statement, scope, matches, { candidateRows, projectedByCoordinate, candidateByCanonicalCoord }, weigh);
    }

    // A FIND result with no items: the status alone, or the failure a status of 400 and above must explain.
    static #emptyFind(
        status: number,
        detail?: string,
        extensions: Readonly<Record<string, unknown>> = {},
    ): FindResult {
        const fields = emptyFindFields();
        if (status >= 400 && detail === undefined) {
            throw new Error(`Log.find: selection returned status ${status} without Problem Details or a diagnostic`);
        }
        return status >= 400
            ? Results.failure(
                "scheme:log",
                status === 404 ? "entry-not-found" : status === 416 ? "range-not-satisfiable" : status === 501 ? "matcher-not-implemented" : "find-failed",
                status,
                detail!,
                fields,
                extensions,
            )
            : { status, ...fields };
    }

    // {§matcher-dispatch} An indexed dialect over rows the index does not yet cover.
    static #incompleteIndex(search: Extract<SearchCandidateSet, { state: "incomplete" }>, what: string): FindResult {
        return Log.#emptyFind(
            503,
            `The persistent search index covers ${search.indexed} of ${search.total} ${what}.`,
            {
                search,
                stage: "search-index",
                retryable: false,
            },
        );
    }

    // {§log-history-projection} The scope the target names: a coordinate, a prefix or a glob, refused when
    // malformed; an exact coordinate that names no row is the miss with its near miss.
    async #findScope(
        statement: FindStatement,
        core: PlurnkSchemeContext,
        allowTargetless: boolean,
        maxLogEntryId: number | null,
    ): Promise<{ scope: ReturnType<typeof pathScope>; glob: string } | FindResult> {
        if (statement.target === null && !allowTargetless) {
            return Log.#emptyFind(
                400,
                "find requires a log target.",
                {
                    retryable: false,
                },
            );
        }

        const pathname = statement.target === null
            ? ""
            : (statement.target.kind === "url" ? statement.target.pathname : statement.target.raw).replace(/^\//, "");
        const glob = coordinateGlob(normalizeLogTarget(pathname));
        if (glob === null) {
            return Log.#emptyFind(
                400,
                `The log target '${pathname}' is malformed.`,
                {
                    target: pathname,
                    recovery: LOG_TARGET_SHAPE,
                    retryable: false,
                },
            );
        }
        const scope = pathScope(glob, false);
        if (scope.kind === "exact") {
            const coordinate = parseCoordinate(scope.pathname);
            if (coordinate === null) throw new Error(`Exact log scope has a malformed coordinate ${JSON.stringify(scope.pathname)}`);
            if (await this.#resolveExactId(coordinate, core, maxLogEntryId) === null) {
                const recovery = await nearMissRecovery(coordinate, core, maxLogEntryId);
                return Log.#emptyFind(
                    404,
                    `No log entry exists at ${statement.target?.raw ?? `log:///${scope.pathname}`}.`,
                    { target: statement.target?.raw ?? `log:///${scope.pathname}`, ...(recovery === undefined ? {} : { recovery }) },
                );
            }
        }
        return { scope, glob };
    }

    // The candidate rows under the scope: the coordinate-scoped superset, then the shell-glob truth over it,
    // which refuses a malformed glob by name.
    static async #selectLogCandidates(
        db: PlurnkSchemeContext["db"],
        sessionId: number,
        scope: ReturnType<typeof pathScope>,
        glob: string,
        maxLogEntryId: number | null,
    ): Promise<{ candidateRows: Candidate[]; rows: Candidate[] } | FindResult> {
        const storedCandidateRows = await db.log_find_candidates.all<Candidate>({
            session_id: sessionId,
            scope_prefix: coordinateCandidatePrefix(scope.candidatePrefix),
            max_id: maxLogEntryId,
        });
        const candidateRows = projectedCoordinateRows(storedCandidateRows);
        let rows: Candidate[];
        try { rows = candidateRows.filter((row) => coordinateScopeMatches(scope, row.coordinate)); }
        catch {
            return Log.#emptyFind(
                400,
                `The log glob '${glob}' is malformed.`,
                {
                    target: glob,
                    retryable: false,
                },
            );
        }
        return { candidateRows, rows };
    }

    // {§matcher-dispatch} The rows an indexed dialect reads, their derivation settled once when the
    // pass has not covered them yet.
    static async #settleIndexedCandidates(
        statement: FindStatement,
        core: PlurnkSchemeContext,
        rows: Candidate[],
        scope: ReturnType<typeof pathScope>,
        maxLogEntryId: number | null,
    ): Promise<Candidate[]> {
        const { db, sessionId } = core;
        // {§matcher-dispatch} — an index-backed dialect (~, &) holds the program until the pass
        // covers its candidates: settle once, then re-read the attachments it produced. The 503s
        // below remain the truth when coverage is still incomplete afterwards.
        if (statement.matcher !== null && (statement.matcher.dialect === "fts" || statement.matcher.dialect === "graph") && core.settleDerivations !== undefined) {
            const coverage = resolveSearchCandidates(rows.map(({ coordinate, deep_hash }) => ({ key: coordinate, deepHash: deep_hash })));
            if (coverage.state === "incomplete") {
                await core.settleDerivations();
                const refreshed = projectedCoordinateRows(await db.log_find_candidates.all<Candidate>({
                    session_id: sessionId,
                    scope_prefix: coordinateCandidatePrefix(scope.candidatePrefix),
                    max_id: maxLogEntryId,
                }));
                const hashes = new Map(refreshed.map((row) => [row.coordinate, row.deep_hash] as const));
                return rows.map((row) => ({ ...row, deep_hash: hashes.get(row.coordinate) ?? row.deep_hash }));
            }
        }
        return rows;
    }

    // Every dialect resolves to one selection per row: rank for ~full-text, the relation index for &graph, every
    // row for a bare listing, and the content matcher otherwise ({§find}).
    static async #selectLogMatches(
        statement: FindStatement,
        core: PlurnkSchemeContext,
        rows: Candidate[],
        projected: LogProjection[],
        maxLogEntryId: number | null,
        scope: ReturnType<typeof pathScope>,
    ): Promise<Match[] | FindResult> {
        const { db, sessionId, mimetypes } = core;
        let matches: Match[];
        if (statement.matcher?.dialect === "fts") {
            const candidateSet = resolveSearchCandidates(
                rows.map(({ coordinate, deep_hash }) => ({ key: coordinate, deepHash: deep_hash })),
            );
            if (candidateSet.state === "incomplete") return Log.#incompleteIndex(candidateSet, "selected log results");
            const ranked = await EntryFts.rankCandidates(
                db, candidateSet.candidates, statement.matcher.raw.slice(1), core.signal,
            );
            if (ranked.status !== 200) {
                return Results.assert({ status: ranked.status, problem: ranked.problem, ...emptyFindFields() });
            }
            matches = ranked.matches.map(({ key, matches: locations }) => ({ pathname: key, matches: locations }));
        } else if (statement.matcher?.dialect === "graph") {
            const candidateSet = resolveSearchCandidates(
                rows.map(({ coordinate, deep_hash }) => ({ key: coordinate, deepHash: deep_hash })),
            );
            if (candidateSet.state === "incomplete") return Log.#incompleteIndex(candidateSet, "selected log results");
            const universeRows = projectedCoordinateRows(await db.log_find_candidates.all<Candidate>({
                session_id: sessionId,
                scope_prefix: null,
                max_id: maxLogEntryId,
            }));
            const universe = resolveSearchCandidates(
                universeRows.map(({ coordinate, deep_hash }) => ({ key: coordinate, deepHash: deep_hash })),
            );
            if (universe.state === "incomplete") return Log.#incompleteIndex(universe, "log results in the relationship universe");
            const graph = await EntryGraph.matchCandidates(
                db,
                universe.candidates,
                candidateSet.candidates,
                statement.matcher.raw,
            );
            if (graph.status !== 200) return { ...graph, ...emptyFindFields() };
            matches = graph.matches.map(({ key, matches: ranges }) => ({ pathname: key, matches: ranges }));
        } else if (statement.matcher === null) {
            matches = projected.map(({ key }) => ({ pathname: key, matches: [] }));
        } else {
            if (mimetypes === undefined) {
                return Log.#emptyFind(
                    501,
                    "Content matching requires the mimetypes capability.",
                    {
                        stage: "matcher",
                        dialect: statement.matcher.dialect,
                        retryable: false,
                    },
                );
            }
            const r = await Matcher.matchCandidates(statement.matcher, projected, mimetypes);
            if (r.status === 415 && scope.kind !== "exact") {
                matches = [];
            } else if (r.status !== 200) {
                if (r.problem === undefined) {
                    throw new Error(`Log.find: matcher returned status ${r.status} without Problem Details`);
                }
                return Results.assert({
                    status: r.status,
                    problem: r.problem,
                    ...emptyFindFields(),
                });
            } else {
                matches = r.matches.map(({ key, matches: ranges }) => ({ pathname: key, matches: ranges }));
            }
        }
        return matches;
    }

    // {§find-result-projection} The matches as catalog resources and the listing's folder scopes, weighed as the
    // packet would weigh them.
    static #projectLogFind(
        statement: FindStatement,
        scope: ReturnType<typeof pathScope>,
        matches: Match[],
        selection: {
            candidateRows: Candidate[];
            projectedByCoordinate: ReadonlyMap<string, LogProjection>;
            candidateByCanonicalCoord: ReadonlyMap<string, Candidate>;
        },
        weigh: typeof contentWeight,
    ): FindResult {
        const { candidateRows, projectedByCoordinate, candidateByCanonicalCoord } = selection;
        const folderSummaries = statement.matcher === null
            ? pathFolderSummaries(scope, candidateRows.map((row) => LogEntryProjection.base(row.coordinate)))
            : [];
        const resources: FindProjectionResource[] = [];
        for (const m of matches) {
            const proj = projectedByCoordinate.get(m.pathname);
            if (proj === undefined) continue;
            const path = `log:///${m.pathname}`;
            const channel: LogCatalogMatch[0] = {
                path,
                mimetype: proj.mimetype,
                weight: weigh(proj.content),
                lines: proj.totalLines,
            };
            const item: LogCatalogMatch = [channel];
            resources.push({ item, match: {
                ...m,
                matches: LineSelection.evidence(m.matches, proj.lineOrdinals),
            } });
        }
        const scopes: CatalogScope[] = [];
        for (const folder of folderSummaries) {
            const members = folder.pathnames.map((coordinate) => candidateByCanonicalCoord.get(coordinate)).filter((row): row is Candidate => row !== undefined);
            const item: CatalogScope = {
                path: `log:///${folder.selector}`,
                items: members.length,
                weight: members.reduce((sum, row) => sum + weigh(projectedByCoordinate.get(row.coordinate)!.content), 0),
            };
            scopes.push(item);
        }
        return projectFindResult(statement, scope, resources, scopes);
    }

    // Core dispatch retains the exact landed effect beside each suppressed log
    // curation event. Direct scheme callers apply the same projection plan.
    async curate(
        statement: KillStatement,
        ctx: CoreSchemeCallContext,
        maxLogEntryId: number | null,
    ): Promise<LogCurationOutcome> {
        const failure = this.#addressFailure(statement.target);
        if (failure !== null) return { result: failure, plan: null };
        const core = this.coreContext(ctx);
        // {§log-kill-scope} — a scoped KILL trims the readable body; the row stays.
        if (statement.lineMarker !== null) return this.#planScoped(statement, core, maxLogEntryId);
        if (statement.target === null) {
            return {
                result: Results.failure(
                    "scheme:log",
                    "target-required",
                    400,
                    "kill requires a log target.",
                    {},
                    { retryable: false },
                ),
                plan: null,
            };
        }
        const pathname = (statement.target.kind === "url"
            ? statement.target.pathname
            : statement.target.raw).replace(/^\//, "");
        return this.#planKill(statement, pathname, core, maxLogEntryId);
    }

    // Resolve a log:/// target — a concrete coordinate or path-glob — to the matched row ids.
    // Whole and scoped KILL share this one path selection; log curation has no positional pagination.
    async #resolveExactId(
        coordinate: LogCoordinate,
        ctx: PlurnkSchemeContext,
        maxLogEntryId: number | null,
    ): Promise<number | null> {
        const row = await ctx.db.log_id_by_coordinate.get<Pick<CoordinateRow, "id" | "origin" | "op" | "attrs" | "tx">>({
            session_id: ctx.sessionId,
            loop_seq: coordinate.loopSeq,
            turn_seq: coordinate.turnSeq,
            sequence: coordinate.sequence,
            max_id: maxLogEntryId,
        });
        return row !== undefined && LogEntryProjection.accepts(coordinate.op, row) ? row.id : null;
    }

    // {§log-kill-scope} — a `|` list is the union of its pieces: one unreadable piece refuses
    // the whole target and names the piece; an empty union is the exact miss's 404 when every piece
    // is an exact coordinate, otherwise the sweep's 204 ({§log-history-projection}).
    async #resolveIds(
        pathname: string,
        ctx: PlurnkSchemeContext,
        maxLogEntryId: number | null,
    ): Promise<{ status: number; ids: number[]; pieces?: readonly { readonly piece: string; readonly ids: readonly number[] }[]; error?: string }> {
        const pieces = splitLogTargets(pathname);
        if (pieces === null) return this.#resolveOne(pathname, ctx, maxLogEntryId);
        const ids = new Set<number>();
        const resolvedPieces: Array<{ readonly piece: string; readonly ids: readonly number[] }> = [];
        for (const piece of pieces) {
            const resolved = await this.#resolveOne(piece, ctx, maxLogEntryId);
            if (resolved.status === 400) return resolved;
            resolvedPieces.push({ piece, ids: resolved.ids });
            for (const id of resolved.ids) ids.add(id);
        }
        if (ids.size > 0) return { status: 200, ids: [...ids], pieces: resolvedPieces };
        return { status: pieces.every((piece) => parseCoordinate(piece) !== null) ? 404 : 204, ids: [] };
    }

    async #resolveOne(
        pathname: string,
        ctx: PlurnkSchemeContext,
        maxLogEntryId: number | null,
    ): Promise<{ status: number; ids: number[]; error?: string }> {
        const { db, sessionId } = ctx;
        const target = normalizeLogTarget(pathname);
        const coord = parseCoordinate(target);
        if (coord !== null) {
            const id = await this.#resolveExactId(coord, ctx, maxLogEntryId);
            return id === null
                ? { status: 404, ids: [] }
                : { status: 200, ids: [id] };
        }
        // {§log-history-projection} — one resolution for every consumer (curation here, find below).
        const glob = coordinateGlob(target);
        if (glob === null) return { status: 400, ids: [], error: `The log target '${pathname}' is malformed.` };
        const scope = pathScope(glob, false);
        const candidates = projectedCoordinateRows(await db.log_match_coordinates.all<CoordinateRow>({
            session_id: sessionId,
            scope_prefix: coordinateCandidatePrefix(scope.candidatePrefix),
            max_id: maxLogEntryId,
        }));
        let matched: CoordinateRow[];
        try { matched = candidates.filter((row) => coordinateScopeMatches(scope, row.coordinate)); }
        catch { return { status: 400, ids: [], error: `The log glob '${glob}' is malformed.` }; }
        // {§log-history-projection} — a well-formed empty selection is a
        // successful no-op and remains outside the error surface.
        if (matched.length === 0) return { status: 204, ids: [] };
        return { status: 200, ids: matched.map((row) => row.id) };
    }

    async #resolveByMatcher(
        statement: KillStatement,
        ctx: PlurnkSchemeContext,
        maxLogEntryId: number | null,
    ): Promise<{ status: number; ids: number[]; problem?: ProblemDetails }> {
        const selected = await this.#find(
            {
                ...statement,
                op: "find",
                body: null,
                lineMarker: { marks: [1, -1] },
            },
            ctx,
            true,
            maxLogEntryId,
        );
        if (selected.status !== 200) return { status: selected.status, ids: [], problem: selected.problem };

        let selectedPaths = selected.results.flatMap((item) => Array.isArray(item) && typeof item[0]?.path === "string"
            ? [item[0].path]
            : []);
        if (selectedPaths.length === 0) {
            if (statement.target === null) {
                throw new Error("A successful broad log matcher selection returned no resource paths");
            }
            const pathname = (statement.target.kind === "url" ? statement.target.pathname : statement.target.raw).replace(/^\//, "");
            const glob = coordinateGlob(normalizeLogTarget(pathname));
            if (glob === null) throw new Error(`Log matcher selected malformed target ${JSON.stringify(pathname)}`);
            const scope = pathScope(glob, false);
            if (scope.kind !== "exact") {
                throw new Error("A successful broad log matcher selection returned no resource paths");
            }
            selectedPaths = [scope.pathname];
        }
        const ids: number[] = [];
        for (const pathname of selectedPaths) {
            const coordinate = parseCoordinate(pathname.replace(/^log:\/\/\//, "").replace(/^\//, ""));
            if (coordinate === null) throw new Error(`Log matcher selected malformed coordinate '${pathname}'`);
            const id = await this.#resolveExactId(coordinate, ctx, maxLogEntryId);
            if (id === null) return { status: 404, ids: [] };
            ids.push(id);
        }
        return ids.length === 0 ? { status: 204, ids: [] } : { status: 200, ids };
    }

    // {§log-history-projection} — one statement lands the whole plan or none of it.
    async #applyDirect(plan: LogCurationPlan, ctx: PlurnkSchemeContext): Promise<void> {
        if (plan.targets.length === 0) return;
        const landed = await ctx.db.log_apply_projection_plan.all<{ id: number }>({
            targets: JSON.stringify(plan.targets.map((target) => ({
                id: target.id,
                activeBefore: target.activeBefore,
                activeAfter: target.activeAfter,
                foldedBefore: LogVisibility.serialize(target.foldedBefore),
                foldedAfter: LogVisibility.serialize(target.foldedAfter),
            }))),
        });
        if (landed.length !== plan.targets.length) {
            throw new Error("Log curation selection changed before its projection plan landed.");
        }
    }

    // {§log-kill-scope} — a scoped KILL suppresses the selected lines from the
    // packet projection; the durable row keeps its canonical body.
    async #planScoped(
        statement: KillStatement,
        ctx: PlurnkSchemeContext,
        maxLogEntryId: number | null,
    ): Promise<LogCurationOutcome> {
        if (statement.matcher !== null) {
            const matched = await this.#resolveByMatcher(statement, ctx, maxLogEntryId);
            if (matched.status === 204) return { result: { status: 204, matched: 0 }, plan: null };
        if (matched.status !== 200) {
            if (matched.problem !== undefined) {
                return {
                    result: Results.assert({ status: matched.status, problem: matched.problem }),
                    plan: null,
                };
            }
            return {
                result: Results.failure(
                    "scheme:log",
                    matched.status === 404 ? "entry-not-found" : "curation-failed",
                    matched.status,
                    "No log entry matches the requested selection.",
                ),
                plan: null,
            };
        }
        return Log.#scopedPlan(statement, ctx, matched.ids, false, undefined, maxLogEntryId);
    }

        if (statement.target === null) {
            return {
                result: Results.failure(
                    "scheme:log",
                    "target-required",
                    400,
                    "A scoped kill requires a log coordinate, prefix, glob, or body pattern.",
                    {},
                    {
                        retryable: false,
                    },
                ),
                plan: null,
            };
        }
        const pathname = (statement.target.kind === "url" ? statement.target.pathname : statement.target.raw).replace(/^\//, "");
        const selected = await this.#resolveIds(pathname, ctx, maxLogEntryId);
        if (selected.status === 204) return { result: { status: 204, matched: 0 }, plan: null };
        if (selected.status !== 200) return Log.#selectionFailure(selected, pathname, ctx, maxLogEntryId, "curation-failed");
        return Log.#scopedPlan(statement, ctx, selected.ids, parseCoordinate(normalizeLogTarget(pathname)) !== null, selected.pieces, maxLogEntryId);
    }

    // {§log-history-projection} — Turn-1 `_plurnk` initialization entries are non-curatable:
    // initialization-only selections and explicit initialization-only `|` pieces refuse atomically,
    // whereas broad sweeps matching curatable rows alongside initialization entries skip initialization rows.
    static async #admitCuratableRows(
        statement: KillStatement,
        rows: readonly CurationTargetRow[],
        pieces: readonly { readonly piece: string; readonly ids: readonly number[] }[] | undefined,
        ctx: PlurnkSchemeContext,
        maxLogEntryId: number | null,
    ): Promise<{ readonly curatable: readonly CurationTargetRow[] } | { readonly refusal: LogCurationOutcome }> {
        if (pieces !== undefined) {
            const byId = new Map(rows.map((row) => [row.id, row]));
            for (const { piece, ids } of pieces) {
                if (ids.length === 0) continue;
                const pieceRows = ids
                    .map((id) => byId.get(id))
                    .filter((row): row is CurationTargetRow => row !== undefined);
                if (pieceRows.length > 0 && pieceRows.every((row) => row.turn_kind === "initialization")) {
                    const refusal = await Log.#initializationRefusal(statement, pieceRows, ctx, maxLogEntryId, piece);
                    if (refusal !== null) return { refusal };
                }
            }
        }
        const curatable = rows.filter((row) => row.turn_kind !== "initialization");
        if (curatable.length === 0) {
            const refusal = await Log.#initializationRefusal(statement, rows, ctx, maxLogEntryId);
            if (refusal !== null) return { refusal };
        }
        return { curatable };
    }

    static async #initializationRefusal(
        statement: KillStatement,
        rows: readonly CurationTargetRow[],
        ctx: PlurnkSchemeContext,
        maxLogEntryId: number | null,
        targetPathname?: string,
    ): Promise<LogCurationOutcome | null> {
        const initRows = rows.filter((row) => row.turn_kind === "initialization");
        if (initRows.length === 0) return null;
        const shown = initRows
            .slice(0, 4)
            .map((row) => `\`log:///${LogEntryProjection.coordinate(row.coordinate, row)}\``)
            .join(", ");
        const listed = initRows.length > 4 ? `${shown} and ${initRows.length - 4} more` : shown;
        const [rawLoopSeq, rawTurnSeq] = initRows[0].coordinate.split("/");
        const loopSeq = Number(rawLoopSeq);
        const initTurnLabel = rawLoopSeq !== undefined && rawTurnSeq !== undefined
            ? `Turn ${rawLoopSeq}/${rawTurnSeq} session initialization`
            : "Session initialization";
        let recovery: string | undefined;
        if (Number.isSafeInteger(loopSeq) && loopSeq >= 1) {
            const loopRows = await ctx.db.log_match_coordinates.all<CoordinateRow>({
                session_id: ctx.sessionId,
                scope_prefix: `${loopSeq}/`,
                max_id: maxLogEntryId,
            });
            const laterTurns = loopRows
                .map((row) => Number(row.coordinate.split("/")[1]))
                .filter((turnSeq) => Number.isSafeInteger(turnSeq) && turnSeq >= 2);
            if (laterTurns.length > 0) {
                const latestTurn = Math.max(...laterTurns);
                const rawPath = targetPathname !== undefined
                    ? targetPathname
                    : statement.target === null
                        ? ""
                        : (statement.target.kind === "url" ? statement.target.pathname : statement.target.raw).replace(/^\//u, "");
                const segments = normalizeLogTarget(rawPath).split("/").filter((s) => s.length > 0);
                const lastSegment = segments.at(-1);
                const opSegment = segments.length >= 4 && segments[3] !== "*" && segments[3] !== "**"
                    ? segments[3]
                    : segments.includes("**")
                        && segments.length >= 2
                        && lastSegment !== undefined
                        && lastSegment !== "*"
                        && lastSegment !== "**"
                        && !/^(?:\d+|\[[\d-]+\])$/u.test(lastSegment)
                        ? lastSegment
                        : undefined;
                const leaf = opSegment !== undefined ? `/*/${opSegment}` : "/*";
                const suggestedPath = latestTurn === 2
                    ? `log:///${loopSeq}/2${leaf}`
                    : `log:///${loopSeq}/[2-${latestTurn}]${leaf}`;
                recovery = `mcp({ server: "plurnk", tool: "kill", aside: "...", arguments: { path: ${JSON.stringify(suggestedPath)} } })`;
            }
        }
        return {
            result: Results.failure(
                "scheme:log",
                "initialization-not-curatable",
                409,
                `${initTurnLabel} ${initRows.length === 1 ? "entry" : "entries"} (${listed}) cannot be curated; zero log entries were modified.`,
                {},
                {
                    ...(recovery === undefined ? {} : { recovery }),
                    retryable: false,
                },
            ),
            plan: null,
        };
    }

    static #curationSummary(
        targets: ReadonlyArray<LogCurationPlan["targets"][number]>,
    ): { retired?: number; trimmed?: number } {
        let retired = 0;
        let trimmed = 0;
        for (const target of targets) {
            if (target.activeAfter === 0) {
                retired += 1;
            } else if (JSON.stringify(target.foldedAfter) !== JSON.stringify(target.foldedBefore)) {
                trimmed += 1;
            }
        }
        return {
            ...(retired > 0 ? { retired } : {}),
            ...(trimmed > 0 ? { trimmed } : {}),
        };
    }

    // {§log-kill-scope} The visibility plan for the selected rows: each row's own target, or the first row's refusal.
    static async #scopedPlan(
        statement: KillStatement,
        ctx: PlurnkSchemeContext,
        ids: number[],
        exact: boolean,
        pieces: readonly { readonly piece: string; readonly ids: readonly number[] }[] | undefined,
        maxLogEntryId: number | null,
    ): Promise<LogCurationOutcome> {
        const rows = await ctx.db.log_curation_targets.all<CurationTargetRow>({ ids: JSON.stringify(ids), turn_id: ctx.turnId });
        if (rows.length !== ids.length) {
            throw new Error("Log curation selection changed before its visibility plan was resolved.");
        }
        const admitted = await Log.#admitCuratableRows(statement, rows, pieces, ctx, maxLogEntryId);
        if ("refusal" in admitted) return admitted.refusal;
        const targets: Array<LogCurationPlan["targets"][number]> = [];
        for (const row of admitted.curatable) {
            const target = Log.#scopedRowTarget(statement, row, exact);
            if ("plan" in target) return target;
            targets.push(target);
        }
        const summary = Log.#curationSummary(targets);
        return {
            result: { status: 200, matched: admitted.curatable.length, ...summary },
            plan: {
                targets,
                add: [],
                remove: [],
            },
        };
    }

    // One row under a scoped KILL: a natively active row retires whole; an emission is curated whole
    // ({§turn-source-resources}) and refused under an exact scope; any other row folds the resolved line range out of its
    // visibility, or refuses with the scope's own Problem.
    static #scopedRowTarget(statement: KillStatement, row: CurationTargetRow, exact: boolean): LogCurationPlan["targets"][number] | LogCurationOutcome {
        if (row.native_active === 1) {
            const folded = LogVisibility.parse(row.folded);
            return { id: row.id, activeBefore: 1, activeAfter: 0, foldedBefore: folded, foldedAfter: folded };
        }
        const body = LogBody.resolve({
            op: row.op,
            attrs: row.attrs,
            tx: row.tx,
            rx: row.rx,
            mimetypeTx: row.mimetype_tx,
            mimetypeRx: row.mimetype_rx,
        });
        const identity = `log:///${LogEntryProjection.coordinate(row.coordinate, row)}`;
        const result = row.mimetype_rx === "application/json"
            ? JSON.parse(row.rx) as unknown
            : null;
        const rawAnchors = LogEntryProjection.op(row) === "read" && isRecord(result) && Object.hasOwn(result, "lineAnchors")
            ? result.lineAnchors
            : [];
        if (!Array.isArray(rawAnchors)) {
            throw new TypeError("A READ log body carries malformed published line anchors.");
        }
        const scope = LogVisibility.resolveScope(
            statement.lineMarker,
            identity,
            body.content,
            rawAnchors as readonly string[],
        );
        if (!scope.ok) {
            return {
                result: Results.failure(
                    "scheme:log",
                    scope.code,
                    scope.status,
                    scope.detail,
                    {},
                    {
                        target: identity,
                        recovery: scope.recovery,
                        retryable: false,
                    },
                ),
                plan: null,
            };
        }
        const before = LogVisibility.parse(row.folded);
        // {§turn-source-resources}: source announcements are curated whole; ordinary rows own their bodies.
        if (LogEntryProjection.isEmission(row)) {
            if (exact) {
                return {
                    result: Results.failure(
                        "scheme:log",
                        "emission-curated-whole",
                        422,
                        "An emission record cannot be line-trimmed.",
                        {},
                        {
                            target: identity,
                            recovery: `mcp({ server: "plurnk", tool: "kill", aside: "...", arguments: { path: ${JSON.stringify(identity)} } })`,
                            retryable: false,
                        },
                    ),
                    plan: null,
                };
            }
            return { id: row.id, activeBefore: 1, activeAfter: 1, foldedBefore: before, foldedAfter: before };
        }
        return {
            id: row.id,
            activeBefore: 1,
            activeAfter: 1,
            foldedBefore: before,
            foldedAfter: LogVisibility.apply(
                before,
                scope.range,
                TextCoordinates.lineCount(body.content),
            ),
        };
    }

    // {§log-kill-scope} A selection that found nothing or could not be read, named as what it was: an exact
    // coordinate's miss carries its near miss, a malformed target the working form.
    static async #selectionFailure(
        selected: { status: number; error?: string },
        pathname: string,
        ctx: PlurnkSchemeContext,
        maxLogEntryId: number | null,
        code: "curation-failed" | "kill-failed",
    ): Promise<LogCurationOutcome> {
        const exact = selected.status === 404 ? parseCoordinate(normalizeLogTarget(pathname)) : null;
        const nearMiss = exact === null ? undefined : await nearMissRecovery(exact, ctx, maxLogEntryId);
        return {
            result: Results.failure(
                "scheme:log",
                selected.status === 404 ? "entry-not-found" : code,
                selected.status,
                selected.error ?? `No log entry matches '${pathname}'.`,
                {},
                {
                    target: pathname,
                    ...(nearMiss === undefined ? {} : { recovery: nearMiss }),
                    ...(selected.status === 400
                        ? {
                            recovery: LOG_TARGET_SHAPE,
                            retryable: false,
                        }
                        : {}),
                },
            ),
            plan: null,
        };
    }

    // {§log-history-projection} — the target and an optional pattern select the rows by
    // intersection, exactly as they do for a scoped KILL; a scope only decides what happens to them.
    async #planKill(
        statement: KillStatement,
        pathname: string,
        ctx: PlurnkSchemeContext,
        maxLogEntryId: number | null,
    ): Promise<LogCurationOutcome> {
        const selected: {
            status: number;
            ids: number[];
            pieces?: readonly { readonly piece: string; readonly ids: readonly number[] }[];
            error?: string;
            problem?: ProblemDetails;
        } = statement.matcher === null
            ? await this.#resolveIds(pathname, ctx, maxLogEntryId)
            : await this.#resolveByMatcher(statement, ctx, maxLogEntryId);
        if (selected.status === 204) return { result: { status: 204, matched: 0 }, plan: null };
        if (selected.problem !== undefined) {
            return { result: Results.assert({ status: selected.status, problem: selected.problem }), plan: null };
        }
        if (selected.status !== 200) return Log.#selectionFailure(selected, pathname, ctx, maxLogEntryId, "kill-failed");
        const rows = await ctx.db.log_curation_targets.all<CurationTargetRow>({
            ids: JSON.stringify(selected.ids),
            turn_id: ctx.turnId,
        });
        if (rows.length !== selected.ids.length) {
            throw new Error("Log KILL selection changed before its projection plan was resolved.");
        }
        const admitted = await Log.#admitCuratableRows(statement, rows, selected.pieces, ctx, maxLogEntryId);
        if ("refusal" in admitted) return admitted.refusal;
        const targets = admitted.curatable.map((row) => {
            const folded = LogVisibility.parse(row.folded);
            return {
                id: row.id,
                activeBefore: 1 as const,
                activeAfter: 0 as const,
                foldedBefore: folded,
                foldedAfter: folded,
            };
        });
        const summary = Log.#curationSummary(targets);
        return {
            result: { status: 200, matched: admitted.curatable.length, ...summary },
            plan: {
                targets,
                add: [],
                remove: [],
            },
        };
    }

    // A whole KILL shares the scoped form's address resolution and retires the current
    // projection without erasing execution evidence. {§log-history-projection}
    async kill(statement: KillStatement, ctx: CoreSchemeCallContext): Promise<SchemeResultBase> {
        const core = this.coreContext(ctx);
        const outcome = await this.curate(statement, core, null);
        if (outcome.plan !== null) await this.#applyDirect(outcome.plan, core);
        return outcome.result;
    }
}
