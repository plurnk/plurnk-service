import { isRecord, isSafeInteger, type LineMarker, type ReadStatement } from "@plurnk/plurnk-contracts";
import { binaryInputMaximum, MimetypeInputLimitError, type Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import type {
    EntryReadResult,
    MatchEvidence,
    StoredEntryData,
} from "@plurnk/plurnk-schemes";
import { Slicer } from "@plurnk/plurnk-schemes";
import type { SchemeManifest, PlurnkSchemeContext } from "../schemes/scheme-types.ts";
import Results from "../sql/results.ts";
import { contentWeight } from "../sql/content-weight.ts";
import LineAnchors from "./line-anchors.ts";
import BodyPreview from "./body-preview.ts";
import ByteView, { type ByteSource } from "./byte-view.ts";
import MimetypeBinary from "./mimetype-binary.ts";
import ReadResolve from "./read-resolve.ts";
import Matcher from "./matcher.ts";
import PatternEdits from "./pattern-edits.ts";

// {§log-wire-format} — a projected image member names its picture: source mimetype and
// the handler's dimensions, read from the member's projection facts, never from the bytes.
const imageOf = (attributes: StoredEntryData["attributes"]): { mimetype: string; width: number; height: number; bytes: number } | null => {
    const projection = attributes?.sourceProjection;
    if (!isRecord(projection) || typeof projection.mimetype !== "string" || !projection.mimetype.startsWith("image/")) return null;
    const facts = projection.facts;
    if (!isRecord(facts) || !isSafeInteger(facts.width) || !isSafeInteger(facts.height) || !isSafeInteger(facts.bytes)) return null;
    return { mimetype: projection.mimetype, width: facts.width, height: facts.height, bytes: facts.bytes };
};

// {§log-wire-format} — a projected PDF member names its document: source mimetype, the
// handler's page count when the page tree is readable ({§mimetype-binary-input}), and its size.
// {§channel-selection} — the stream address a log execution item recorded, when the scheme supplied it.
const streamOf = (attributes: StoredEntryData["attributes"]): string | null => {
    const stream = attributes?.stream;
    return typeof stream === "string" ? stream : null;
};

const documentOf = (attributes: StoredEntryData["attributes"]): { mimetype: string; pages: number | null; bytes: number } | null => {
    const projection = attributes?.sourceProjection;
    if (!isRecord(projection) || projection.mimetype !== "application/pdf") return null;
    const facts = projection.facts;
    if (!isRecord(facts) || !isSafeInteger(facts.bytes)) return null;
    const pages = isSafeInteger(facts.pages) ? facts.pages : null;
    return { mimetype: projection.mimetype, pages, bytes: facts.bytes };
};

const audioOf = (attributes: StoredEntryData["attributes"]): { mimetype: string; duration: number | null; bytes: number } | null => {
    const projection = attributes?.sourceProjection;
    if (!isRecord(projection) || typeof projection.mimetype !== "string" || !projection.mimetype.startsWith("audio/")) return null;
    const facts = projection.facts;
    if (!isRecord(facts) || !isSafeInteger(facts.bytes)) return null;
    const duration = typeof facts.duration === "number" && Number.isFinite(facts.duration) && facts.duration >= 0 ? facts.duration : null;
    return { mimetype: projection.mimetype, duration, bytes: facts.bytes };
};

export interface AnchoredReadResult extends EntryReadResult {
    // {§read} — a positional slice reads as the text primitive; the channel's
    // own mimetype rides beside it so a consumer can still run the channel's handlers.
    readonly sourceMimetype?: string;
    readonly lineOrdinals?: readonly number[];
    readonly lineAnchorIdentity?: string;
    readonly lineAnchors?: readonly string[];
    readonly lineNumberWidth?: number;
    readonly nativeContentHash?: string;
    readonly unmaterializedByteWindow?: readonly [number, number];
}

interface ReadProjectionOptions {
    readonly statement: ReadStatement;
    readonly manifest: SchemeManifest;
    readonly publishesLineAnchors: boolean;
    readonly target: string;
    readonly identity: string;
    readonly representation: StoredEntryData;
    readonly mimetypes: Mimetypes | undefined;
    readonly context?: PlurnkSchemeContext;
    readonly readTokenLimit?: () => Promise<number | null>;
    readonly bytes?: ByteSource;
    readonly visibleLines?: Readonly<Record<string, readonly number[]>>;
    readonly retainNative?: (bytes: Uint8Array) => Promise<string>;
    // {§channel-selection} — the curation ruler the catalog weighed channels with, so a
    // READ receipt names the resource's other channels with the same `tokens` FIND shows.
    readonly weigh?: (text: string) => number;
}

// {§scheme-surface} Core's one exact-resource projection over a complete canonical
// representation. Storage adapters supply channels; this layer owns channel
// selection, binary admission, text coordinates, line-anchor projection, and
// composition of the selected producer's durable result.
export default class ReadProjector {
    static #producerResult(
        projected: AnchoredReadResult,
        source: StoredEntryData["channels"][string] | undefined,
        isStream = false,
    ): AnchoredReadResult {
        if (projected.status >= 400) return projected;
        const producerResult = source?.producerResult;
        // {§read}/{§exec-stream} — completed output stays readable, including failed commands.
        const contentDelivered = isStream && typeof projected.content === "string" && projected.content.length > 0;
        const liveness = source === undefined || source.state === "static"
            ? {}
            : { terminal: source.state !== "active" && source.state !== "passive" };
        return producerResult === undefined || (producerResult.status >= 400 && contentDelivered)
            ? { ...projected, ...liveness }
            : Results.assertReadResult({ ...producerResult, ...projected, ...liveness, status: producerResult.status });
    }

    static async *#chunks(source: ByteSource): AsyncIterable<Uint8Array> {
        const size = await source.size();
        if (size === null) return;
        const chunkSize = 64 * 1024;
        for (let start = 1; start <= size; start += chunkSize) {
            yield await source.read(start, Math.min(size, start + chunkSize - 1));
        }
    }

    // {§binary-parity} — one hexadecimal octet per line under the text coordinate algebra: without a
    // scope the first page of bytes ({§packet}), `<a,b>` selects bytes, `<1,-1>` is everything.
    // The source is sized, then only the window is read; the source mimetype is never relabelled.
    static async #projectBytes(
        statement: ReadStatement,
        target: string,
        source: ByteSource,
        sourceMimetype: string,
        channel: string | null,
        failure: (code: string, status: number, detail: string, fields?: Readonly<Record<string, unknown>>, extensions?: Readonly<Record<string, unknown>>) => EntryReadResult,
        fitOpts?: Pick<ReadProjectionOptions, "context" | "readTokenLimit" | "weigh">,
    ): Promise<AnchoredReadResult> {
        if (LineAnchors.hasAnchor(statement.lineMarker)) {
            return failure(
                "line-anchor-unsupported",
                400,
                `The byte view of ${target} publishes no anchors.`,
                {},
                { target, recovery: 'Use byte coordinates: `range: "first,last"`.', retryable: false },
            );
        }
        const total = await source.size();
        if (total === null) return failure("entry-not-found", 404, `No bytes exist at ${target}.`);
        if (statement.matcher !== null) {
            if (statement.lineMarker !== null) {
                const bounds = Slicer.window(statement.lineMarker, total, "byte");
                if (bounds.status !== 200) return { ...bounds, content: null, mimetype: sourceMimetype, channel };
            }
            const loaded = await ByteView.load(source, target);
            if (!("bytes" in loaded)) return { ...loaded, content: null, mimetype: sourceMimetype, channel };
            const match = await ByteView.match(statement.matcher, loaded.bytes);
            if (match.status >= 400) return { status: match.status, problem: match.problem, content: null, mimetype: sourceMimetype, channel };
            const matches = match.matches ?? [];
            const visibleLines = PatternEdits.lines(matches, { from: 1, to: total });
            const projected = await ReadResolve.resolve({
                content: ByteView.hexLines(loaded.bytes), mimetype: "text/plain",
                lineMarker: statement.lineMarker, visibleLines,
            });
            return {
                ...projected, mimetype: sourceMimetype, channel, projection: ByteView.PROJECTION,
                ...(projected.range === undefined ? {} : { range: { ...projected.range, unit: "byte" } }),
                matched: statement.lineMarker === null ? visibleLines.length : (projected.lineOrdinals?.length ?? 0),
                matches: PatternEdits.visible(matches, projected.lineOrdinals ?? []),
            };
        }
        const marker: LineMarker = statement.lineMarker ?? BodyPreview.firstPage();
        const window = Slicer.window(marker, total, "byte");
        if (window.status !== 200) {
            return {
                ...window,
                content: null,
                mimetype: sourceMimetype,
                channel,
            };
        }
        if (window.start === null || window.start === undefined || window.end === null || window.end === undefined) {
            return { status: 204, content: "", mimetype: sourceMimetype, channel, range: window.range };
        }
        const requestedBytes = window.end - window.start + 1;
        const ceiling = binaryInputMaximum();
        if (ceiling >= 0 && requestedBytes > ceiling) {
            return failure(
                "bytes-too-large",
                413,
                `'${target}' selection holds ${requestedBytes} bytes; the byte read ceiling is ${ceiling}.`,
                {},
                { target, requestedBytes, total, ceiling, retryable: false },
            );
        }
        const readTokenLimit = fitOpts?.readTokenLimit ?? fitOpts?.context?.readTokenLimit;
        const tokenLimit = fitOpts?.weigh === contentWeight && readTokenLimit !== undefined
            ? await readTokenLimit()
            : null;
        if (tokenLimit !== null && Math.ceil(ByteView.renderedHexBodyChars(window.start, window.end) / 2) > tokenLimit) {
            return {
                status: 200,
                content: "00",
                unmaterializedByteWindow: [window.start, window.end],
                mimetype: sourceMimetype,
                channel,
                startLine: window.start,
                range: window.range,
                projection: ByteView.PROJECTION,
            };
        }
        const content = ByteView.hexLines(await source.read(window.start, window.end));
        return {
            status: content === "" ? 204 : 200,
            content,
            mimetype: sourceMimetype,
            channel,
            startLine: window.start,
            range: window.range,
            projection: ByteView.PROJECTION,
        };
    }

    static async project(opts: ReadProjectionOptions): Promise<AnchoredReadResult> {
        const marker = opts.statement.lineMarker;
        const normalization = marker === null || LineAnchors.hasAnchor(marker)
            ? undefined : Slicer.readScope(marker);
        if (normalization !== undefined) {
            const projected = await ReadProjector.project({
                ...opts,
                statement: { ...opts.statement, lineMarker: { marks: [...normalization.canonical] } },
            });
            return {
                ...projected,
                ...(projected.range === undefined ? {} : {
                    range: { ...projected.range, requested: [0, normalization.requested[1]] },
                }),
                ...(projected.status >= 400 ? {} : {
                    scopeNormalizations: [normalization, ...(projected.scopeNormalizations ?? [])],
                }),
            };
        }
        const attributes = opts.representation.attributes;
        const sourceProjection = attributes?.sourceProjection;
        const projected = isRecord(sourceProjection) && typeof sourceProjection.mimetype === "string" ? sourceProjection.mimetype : undefined;
        const mimetype = projected ?? opts.representation.channels[opts.manifest.defaultChannel]?.mimetype;
        const native = mimetype?.startsWith("image/") || mimetype?.startsWith("audio/") || mimetype === "application/pdf";
        const selected = opts.statement.target?.fragment ?? opts.manifest.defaultChannel;
        const mediaView = selected === opts.manifest.defaultChannel || selected === ByteView.CHANNEL || selected === "readable";
        let content: Uint8Array | null = null;
        let bytes = opts.bytes;
        if (native && mediaView && bytes !== undefined) {
            const size = await bytes.size();
            if (size !== null) {
                const maximumBytes = binaryInputMaximum();
                if (maximumBytes >= 0 && size > maximumBytes) throw new MimetypeInputLimitError({ mimetype: mimetype, maximumBytes, observedBytes: size });
                content = Buffer.from(await bytes.read(1, size));
                const snapshot = content;
                bytes = { size: async () => snapshot.byteLength, read: async (start, end) => snapshot.subarray(start - 1, end) };
            }
        }
        const result = await ReadProjector.#project({ ...opts, ...(bytes === undefined ? {} : { bytes }) });
        if (result.status >= 300 || !("image" in result || "document" in result || "audio" in result)) return result;
        const hash = content !== null && opts.retainNative !== undefined
            ? await opts.retainNative(content)
            : attributes?.nativeContentHash;
        return typeof hash === "string" ? { ...result, nativeContentHash: hash } : result;
    }

    static async #project(opts: ReadProjectionOptions): Promise<AnchoredReadResult> {
        const { statement, manifest, target, identity, representation, mimetypes, bytes } = opts;
        const fragment = statement.target?.fragment ?? null;
        const selected = fragment ?? manifest.defaultChannel;
        const channel = selected === "" ? null : selected;
        const availableChannels = [...new Set([manifest.defaultChannel, ...Object.keys(manifest.channels)])].filter((candidate) =>
            candidate.length > 0 && Object.hasOwn(representation.channels, candidate));
        const defaultRepresentation = representation.channels[manifest.defaultChannel];
        const binary = mimetypes !== undefined && defaultRepresentation !== undefined
            && await MimetypeBinary.isBinaryMimetype(defaultRepresentation.mimetype, mimetypes);
        const projection = binary && bytes !== undefined && (selected === manifest.defaultChannel || selected === ByteView.CHANNEL || selected === "readable")
            ? await mimetypes.projectReadableStream(ReadProjector.#chunks(bytes), defaultRepresentation.mimetype)
            : null;
        const attributes = projection === null ? representation.attributes
            : { sourceProjection: { mimetype: projection.sourceMimetype, facts: projection.facts } };
        const image = imageOf(attributes);
        const document = documentOf(attributes);
        const audio = audioOf(attributes);
        // {§channel-selection} — source and derived READs name the same discoverable channels.
        const siblings = opts.weigh === undefined ? [] : Object.entries(representation.channels)
            .filter(([name]) => name !== selected)
            .map(([name, data]) => [`#${name}`, opts.weigh!(data.content)] as const);
        const withAttachmentFacts = (result: AnchoredReadResult): AnchoredReadResult => ({
            ...result,
            ...(siblings.length === 0 ? {} : { channels: Object.fromEntries(siblings) }),
            ...(image === null ? {} : { image }),
            ...(document === null ? {} : { document }),
            ...(audio === null ? {} : { audio }),
        });
        const failure = (
            code: string,
            status: number,
            detail: string,
            fields: Readonly<Record<string, unknown>> = {},
            extensions: Readonly<Record<string, unknown>> = {},
        // {§read} The failure is a read result: the members a read result names, then the
        // scheme's own fields, as the failure builder lays them out.
        ): EntryReadResult => Results.failure(`scheme:${manifest.name}`, code, status, detail, { content: null, mimetype: null, channel, ...fields }, extensions);

        // {§binary-parity} — `#bytes` is the raw view of any resource whose scheme supplies bytes.
        if (selected === ByteView.CHANNEL && !Object.hasOwn(manifest.channels, selected)) {
            if (bytes === undefined) {
                return failure(
                    "bytes-unavailable",
                    501,
                    `The representation at ${target} supplies no bytes.`,
                    {},
                    { target, retryable: false },
                );
            }
            const sourceMimetype = representation.channels[manifest.defaultChannel]?.mimetype ?? "application/octet-stream";
            return ReadProjector.#producerResult(withAttachmentFacts(await ReadProjector.#projectBytes(
                statement,
                target,
                bytes,
                sourceMimetype,
                ByteView.CHANNEL,
                failure,
                { context: opts.context, readTokenLimit: opts.readTokenLimit, weigh: opts.weigh },
            )), defaultRepresentation);
        }
        let selectedRepresentation = Object.hasOwn(representation.channels, selected)
            ? representation.channels[selected]
            : selected === "readable"
                && Object.hasOwn(manifest.channels, "readable")
                && isRecord(attributes?.sourceProjection)
                && attributes.sourceProjection.disposition === "projected"
                ? defaultRepresentation
                : undefined;
        if ((selected !== manifest.defaultChannel && !Object.hasOwn(manifest.channels, selected)) || selectedRepresentation === undefined) {
            // {§channel-selection} (#502) — a representation that names the stream its
            // item produced (a log execution item) points the miss at `<stream>#<channel>`, the way a
            // range miss names the available range; the model conflates the two addresses because
            // they share their coordinate.
            const stream = streamOf(representation.attributes);
            const pointer = stream !== null && selected !== "" ? `${stream}#${selected}` : null;
            return failure(
                "channel-not-found",
                404,
                `${selected === "" ? "The default channel" : `Channel #${selected}`} does not exist at ${target}${
                    pointer === null ? "." : `; the command's streams live at ${pointer}.`}`,
                { channel: null },
                {
                    requestedChannel: selected,
                    availableChannels,
                    ...(pointer !== null
                        ? { stream, recovery: `mcp({ server: "plurnk", tool: "read", aside: "...", arguments: { path: ${JSON.stringify(pointer)} } })` }
                        : {}),
                    retryable: false,
                },
            );
        }

        const originalMimetype = selectedRepresentation.mimetype;
        let mediaProjected = false;
        const rawMarker = statement.lineMarker;
        const wholeResourceRead = rawMarker !== null
            && rawMarker.marks.length === 2
            && rawMarker.marks[0] === 1
            && rawMarker.marks[1] === -1;
        const hasReadableSibling = Object.hasOwn(representation.channels, "readable");
        const sourceProjectionOverLimit = isRecord(representation.attributes?.sourceProjection)
            && representation.attributes.sourceProjection.disposition === "input-limit";
        if (
            selected === manifest.defaultChannel
            && statement.matcher === null
            && !sourceProjectionOverLimit
            && ((!hasReadableSibling && (rawMarker === null || wholeResourceRead)) || (hasReadableSibling && wholeResourceRead))
            && await MimetypeBinary.isBinaryMimetype(selectedRepresentation.mimetype, mimetypes)
        ) {
            const binarySummary = projection !== null
                ? projection.content
                : bytes !== undefined
                    ? `${selectedRepresentation.mimetype}, ${(await bytes.size()) ?? 0} bytes`
                    : null;
            if (binarySummary !== null) {
                selectedRepresentation = {
                    ...selectedRepresentation,
                    content: binarySummary,
                    mimetype: "text/markdown",
                };
                mediaProjected = true;
            }
        }

        if (await MimetypeBinary.isBinaryMimetype(selectedRepresentation.mimetype, mimetypes)) {
            // {§binary-parity} — a binary channel reads as its bytes; readable text is a separate channel.
            if (bytes !== undefined) {
                return ReadProjector.#producerResult(withAttachmentFacts(await ReadProjector.#projectBytes(
                    statement,
                    target,
                    bytes,
                    selectedRepresentation.mimetype,
                    channel,
                    failure,
                    { context: opts.context, readTokenLimit: opts.readTokenLimit, weigh: opts.weigh },
                )), selectedRepresentation, manifest.channels[selected] === "text/stream");
            }
            return failure(
                "binary-read-unsupported",
                415,
                channel === null
                    ? `The representation at ${target} is binary and cannot be rendered.`
                    : `The #${channel} channel is binary and cannot be rendered.`,
                { mimetype: selectedRepresentation.mimetype },
            );
        }

        const publishesLineAnchors = opts.publishesLineAnchors && !mediaProjected;
        let lineMarker: LineMarker | null;
        if (LineAnchors.hasAnchor(statement.lineMarker)) {
            if (!publishesLineAnchors) {
                return failure(
                    "line-anchor-unsupported",
                    400,
                    `The representation at ${target} does not publish line anchors.`,
                    {},
                    {
                        target,
                        retryable: false,
                    },
                );
            }
            const anchorResolution = LineAnchors.resolve(
                LineAnchors.tokens(identity, selectedRepresentation.content),
                statement.lineMarker,
            );
            if (!anchorResolution.ok) {
                if (anchorResolution.failure.kind === "invalid") {
                    return failure(
                        "line-anchor-invalid",
                        400,
                        LineAnchors.invalidCoordinateDetail,
                        {},
                        {
                            target,
                            recovery: LineAnchors.invalidCoordinateRecovery,
                            retryable: false,
                        },
                    );
                }
                return failure(
                    "line-anchor-collision",
                    409,
                    `read coordinates collided with current content at ${target}.`,
                    {},
                    {
                        target,
                        retryable: false,
                    },
                );
            }
            lineMarker = anchorResolution.marker;
        } else {
            lineMarker = statement.lineMarker as LineMarker | null;
        }

        // {§read} — a matcher selects the lines the READ renders: every line a match
        // touches, in source order, inside the scope, with its ordinary anchors. Zero matches is
        // an empty read, never a failure; `matched` counts the selected lines inside the scope.
        let visibleLines = opts.visibleLines?.[selected];
        let matches: readonly MatchEvidence[] | undefined;
        if (statement.matcher !== null) {
            if (mimetypes === undefined) throw new Error("ReadProjector: a READ pattern requires the mimetypes capability");
            const match = opts.context === undefined || statement.target === null
                ? await Matcher.matchAgainstContent(PatternEdits.lineAnchored(statement.matcher), selectedRepresentation.content, selectedRepresentation.mimetype, mimetypes)
                : await Matcher.matchResource(statement.matcher, {
                    content: selectedRepresentation.content, mimetype: selectedRepresentation.mimetype,
                    target: statement.target, ...(visibleLines === undefined ? {} : { visibleLines }),
                }, opts.context);
            if (match.status >= 400 || match.status === 203) {
                return Results.assertReadResult({
                    ...(match.problem === undefined
                        ? failure("pattern-unapplicable", 422, match.reason ?? `The pattern could not be applied to ${target}.`, {}, { target, retryable: false })
                        : { status: match.status >= 400 ? match.status : 422, problem: match.problem }),
                    content: null,
                    mimetype: null,
                    channel,
                });
            }
            matches = match.matches ?? [];
            if (matches.some(({ region, enclosingRegion }) => region === undefined && enclosingRegion === undefined)) {
                return failure("pattern-source-unlocated", 422, "The pattern selected a value without source coordinates.");
            }
            const ordered = PatternEdits.lines(matches, null);
            visibleLines = visibleLines === undefined ? ordered : ordered.filter((line) => visibleLines!.includes(line));
        }
        let resolved = await ReadResolve.resolve({
            content: selectedRepresentation.content,
            mimetype: selectedRepresentation.mimetype,
            lineMarker,
            ...(visibleLines === undefined ? {} : { visibleLines }),
        });
        // {§read} — a plain line range starting past the end of nonempty content asks for
        // more than there is: the answer is no lines with the extent, as an empty FIND page is (#759).
        // A command's log row keeps its refusal: there the range is the address mistake, and the
        // refusal names the stream below ({§read}).
        const [first, last] = lineMarker?.marks.length === 2 ? lineMarker.marks : [];
        if (resolved.status === 416 && visibleLines === undefined && streamOf(representation.attributes) === null
            && resolved.range !== undefined && resolved.range.unit === "line" && resolved.range.total > 0
            && typeof first === "number" && typeof last === "number" && first > resolved.range.total
            && (last === -1 || last >= first)) {
            resolved = { ...(await ReadResolve.resolve({
                content: selectedRepresentation.content,
                mimetype: selectedRepresentation.mimetype,
                lineMarker: { marks: [-1] },
            })), range: resolved.range };
        }
        // A whole-resource pattern READ pages through every selected line; a scoped one renders
        // exactly the selected lines the scope holds.
        const matched = statement.matcher === null || visibleLines === undefined
            ? undefined
            : lineMarker === null ? visibleLines.length : (resolved.lineOrdinals?.length ?? 0);
        if (resolved.status >= 400) {
            if (resolved.problem !== undefined) {
                // {§read} — a 416 on a stream-bearing log execution item carries the
                // stream's address as a fact; it names no cause ({§diagnostic-observation}).
                const stream = resolved.status === 416
                    ? streamOf(representation.attributes)
                    : null;
                return Results.assertReadResult({
                    ...resolved,
                    ...(stream === null ? {} : { problem: { ...resolved.problem, stream } }),
                    content: null,
                    channel,
                });
            }
            if (resolved.reason === undefined) {
                throw new Error(
                    `ReadProjector: text projection returned status ${resolved.status} without Problem Details or a diagnostic`,
                );
            }
            return failure(
                resolved.status === 416
                    ? "range-not-satisfiable"
                    : "read-resolution-failed",
                resolved.status,
                resolved.reason,
                { mimetype: resolved.mimetype },
                {
                    ...(resolved.range === undefined
                        ? {}
                        : { range: resolved.range, stage: "projection" }),
                },
            );
        }

        const projected = withAttachmentFacts({
            ...resolved,
            channel,
            ...(resolved.mimetype === originalMimetype ? {} : { sourceMimetype: originalMimetype }),
            ...(matched === undefined ? {} : { matched }),
            ...(matches === undefined ? {} : { matches: PatternEdits.visible(matches, resolved.lineOrdinals ?? [], resolved.region) }),
        });
        const result = ReadProjector.#producerResult(projected, selectedRepresentation, channel !== null && manifest.channels[channel] === "text/stream");
        if (
            (result.status !== 200 && result.status !== 204)
            || typeof result.content !== "string"
        ) {
            return result;
        }
        if (!publishesLineAnchors) return { ...result, lineAnchorIdentity: identity };
        const startLine = result.startLine ?? 1;
        const sourceAnchors = resolved.lineOrdinals === undefined ? undefined : LineAnchors.tokens(identity, selectedRepresentation.content);
        return {
            ...result,
            lineAnchorIdentity: identity,
            lineAnchors: resolved.lineOrdinals === undefined ? LineAnchors.project(
                identity,
                selectedRepresentation.content,
                result.content,
                startLine,
            ) : resolved.lineOrdinals.map((ordinal) => sourceAnchors![ordinal - 1]),
            lineNumberWidth: LineAnchors.lineNumberWidth(selectedRepresentation.content),
        };
    }
}
