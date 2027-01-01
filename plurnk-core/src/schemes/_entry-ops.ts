import EntryCrud, { entryChannelRevision, normalizeEntryChangeActor } from "./_entry-crud.ts";
import EntryReadable from "./_entry-readable.ts";
import type { LineMarker, RangeExtent, ReadStatement, TextRegion } from "@plurnk/plurnk-contracts";
import { entryCoordinateOf, missDetail, missExtensions, renderAddress } from "../sql/plurnk-uri.ts";
import type { PlurnkSchemeContext, SchemeManifest } from "./scheme-types.ts";
import ByteView, { type ByteSource } from "../content/byte-view.ts";
import EntryManifest from "./_entry-manifest.ts";
import { EDIT_NOOP_DETAIL, EditCollision, LineAnchors, MimetypeBinary, ReadProjector, editReceipt } from "../content/index.ts";
import type { AnchoredReadResult } from "../content/read-projector.ts";
import type { EditBatchReceipt, LineAnchorPrecondition } from "../content/index.ts";
import Results, { type SchemeResultBase } from "../sql/results.ts";
import { isSqliteTooBig } from "./file-materialization.ts";
import ChannelSegments from "./ChannelSegments.ts";
import { PathMimetype, Slicer, TEXT_PRIMITIVE_MIMETYPE, type MatchEvidence, type ResolvedEditStatement, type ScopeNormalization, type StoredEntryData } from "@plurnk/plurnk-schemes";
import { contentHash } from "../sql/content-hash.ts";
import DbProjectionCaps from "./caps/DbProjectionCaps.ts";
import NativeContent from "./NativeContent.ts";
import FileAddress from "../sql/FileAddress.ts";
import ToolResources from "../teaching/ToolResources.ts";
import MembershipMaterialization from "./MembershipMaterialization.ts";

// Shared static-method helpers for workspace entry-bearing schemes.
// Each scheme passes its manifest; helpers extract scheme name, channels,
// and defaultChannel. Channel routing
// follows SPEC {§channel-selection}: path.fragment ?? manifest.defaultChannel.

// Produce the aggregate scheme receipt owned by
// {§scheme-operation-dispatch}; core projects each authored row under
// {§edit-result-receipt-projection}.
export type EditResult = SchemeResultBase & { entryId: number | null; channel: string | null; editReceipt?: EditBatchReceipt | null };
// startLine = 1-indexed position the content starts at in the original
// source. Lets the render layer prefix N: correctly for both full
// reads (start=1) and <L> slices (start=N). Null when not line-relevant
// (errors).
export type ReadResult = SchemeResultBase & {
    content: string | null;
    mimetype: string | null;
    channel: string | null;
    startLine?: number | null;
    region?: TextRegion;
    range?: RangeExtent;
    reason?: string;
};

interface ReadAddress {
    readonly authority?: string;
    readonly pathname?: string;
}

export default class EntryOps {
    static #coordinateOf(
        statement: { target: ResolvedEditStatement["target"] },
        manifest: SchemeManifest,
    ): { authority: string; pathname: string } {
        const t = statement.target;
        if (t === null) throw new Error("unreachable");
        return entryCoordinateOf(t, manifest.authority ?? "namespace");
    }

    static #fragmentOf(statement: { target: ResolvedEditStatement["target"] }): string | null {
        return statement.target?.fragment ?? null;
    }

    static #resolveChannel(fragment: string | null, channels: Record<string, string>, defaultChannel: string): string | null {
        const target = fragment ?? defaultChannel; // fragment selects the named channel; absent → default — {§channel-selection} {§channel-selection}
        // The default may be dynamically typed even alongside declared siblings.
        // A non-default fragment must be a declared channel. {§manifest}
        if (target === defaultChannel) return target;
        if (!Object.hasOwn(channels, target)) return null; // {§channel-selection}
        return target;
    }

    // {§channel-selection} — report the addressed channel and available names.
    static #channelMiss(
        fragment: string | null,
        scheme: string,
        authority: string,
        pathname: string,
        channels: Record<string, string>,
        defaultChannel: string,
    ): { detail: string; extensions: Readonly<Record<string, unknown>> } {
        const availableChannels = [...new Set([defaultChannel, ...Object.keys(channels)])].filter((channel) => channel.length > 0);
        const requestedChannel = fragment ?? defaultChannel;
        return {
            detail: `Channel #${requestedChannel} does not exist at ${EntryManifest.toPath(scheme, authority, pathname)}.`,
            extensions: {
                requestedChannel,
                availableChannels,
                retryable: false,
            },
        };
    }

    static async editWorkspaceEntryBatch(
        statements: readonly ResolvedEditStatement[],
        ctx: PlurnkSchemeContext,
        manifest: SchemeManifest,
        precondition: LineAnchorPrecondition | null = null,
        patternEdit = false,
    ): Promise<EditResult> {
        LineAnchors.assertResolved(statements);
        const failure = (
            code: string,
            status: number,
            detail: string,
            fields: Pick<EditResult, "entryId" | "channel">,
            extensions: Readonly<Record<string, unknown>> = {},
        ): EditResult => Results.failure(`scheme:${manifest.name}`, code, status, detail, fields, extensions);
        const statement = statements[0];
        if (statement === undefined) {
            return failure(
                "edit-empty",
                400,
                "edit requires at least one statement.",
                { entryId: null, channel: null },
                {
                    retryable: false,
                },
            );
        }
        if (statement.target === null) {
            return failure(
                "edit-target-required",
                400,
                "edit requires a target path.",
                { entryId: null, channel: null },
                {
                    retryable: false,
                },
            );
        }

        const { db, workspaceId } = ctx;
        const { name: scheme, channels, defaultChannel } = manifest;

        const fragment = EntryOps.#fragmentOf(statement);
        const { authority, pathname } = EntryOps.#coordinateOf(statement, manifest);
        const targetChannel = EntryOps.#resolveChannel(fragment, channels, defaultChannel);
        if (targetChannel === null) {
            const miss = EntryOps.#channelMiss(fragment, scheme, authority, pathname, channels, defaultChannel);
            return failure("channel-not-found", 404, miss.detail, { entryId: null, channel: null }, miss.extensions);
        }
        // {§channel-selection} — the projection follows its source; it is never written.
        if (EntryReadable.isDerived(targetChannel)) {
            return failure(
                "channel-derived",
                400,
                `#${targetChannel} is derived from #${defaultChannel} and is not written.`,
                { entryId: null, channel: targetChannel },
                { channel: targetChannel, source: defaultChannel, retryable: false },
            );
        }
        for (const candidate of statements.slice(1)) {
            if (candidate.target === null
                || EntryOps.#coordinateOf(candidate, manifest).authority !== authority
                || EntryOps.#coordinateOf(candidate, manifest).pathname !== pathname
                || EntryOps.#fragmentOf(candidate) !== fragment) {
                return failure(
                    "edit-batch-mismatch",
                    400,
                    "The edit batch spans multiple resources or channels.",
                    { entryId: null, channel: targetChannel },
                    {
                        retryable: false,
                    },
                );
            }
        }

        const existing = await db.crud_find_workspace_entry.get<{ id: number }>({ workspace_id: workspaceId, scheme, authority, pathname });

        // Non-default channel write requires the entry to exist ({§channel-selection}).
        if (existing === undefined && fragment !== null) {
            return failure("entry-not-found", 404, missDetail(scheme, EntryManifest.toPath(scheme, authority, pathname)), { entryId: null, channel: targetChannel }, missExtensions(scheme, EntryManifest.toPath(scheme, authority, pathname)));
        }

        const channel = existing === undefined
            ? undefined
            : await db.ops_read_channel.get<{ content: string; mimetype: string }>({
                workspace_id: workspaceId,
                scheme,
                authority,
                pathname,
                channel: targetChannel,
            });

        // {§zero-width-column-one-insert} Resolve a type only for a new channel.
        const effectiveMimetype = channel?.mimetype
            ?? await PathMimetype.resolve(
                pathname,
                channels[targetChannel] ?? TEXT_PRIMITIVE_MIMETYPE,
                ctx.mimetypes,
            );

        // 415 on binary entries (SPEC.md {§op-invariants}).
        if (await MimetypeBinary.isBinaryMimetype(effectiveMimetype, ctx.mimetypes)) {
            return failure("binary-edit-unsupported", 415, `The #${targetChannel} channel is binary and cannot be edited.`, { entryId: existing?.id ?? null, channel: targetChannel });
        }

        // Read current content unconditionally for diff generation (M.12 —
        // surface diff in EDIT response so wrong-marker mistakes are visible).
        const originalContent = channel?.content ?? "";
        if (precondition !== null && !LineAnchors.satisfies(precondition, originalContent)) {
            return EditCollision.result(precondition.identity, {
                entryId: existing?.id ?? null,
                channel: targetChannel,
            });
        }

        // `<scope>` always addresses the selected channel's textual representation.
        // Structured query dialects locate content but never redefine mutation coordinates.
        // A missing selected channel has nothing to scope into, so a markerless body
        // becomes that channel's content. {§edit}: an
        // existing selected channel has no easy-clobber path: a marker is REQUIRED,
        // even for a deliberate full rewrite (`<1,-1>` states that intent explicitly).
        let newContent: string;
        let scopeNormalizations: ReadonlyArray<ScopeNormalization> | undefined;
        let merges: ReturnType<typeof Slicer.lineMarkerEditBatch>["merges"];
        let appliedEdits: ReturnType<typeof Slicer.lineMarkerEditBatch>["applied"];
        const channelExists = channel !== undefined;
        if (channelExists && existing === undefined) {
            throw new Error("An entry channel cannot exist without its owning entry.");
        }
        const existingEntryId = existing?.id ?? null;
        if (channelExists && statements.some(({ lineMarker }) => lineMarker === null)) {
            const address = EntryManifest.channelPath(
                { scheme, authority, pathname },
                targetChannel,
                defaultChannel,
                scheme === "file" ? await FileAddress.projectRoot(ctx) : null,
            );
            return failure(
                "line-marker-required",
                400,
                "edit of an existing entry requires `range` or `pattern`.",
                { entryId: existingEntryId, channel: targetChannel },
                {
                    recovery: `mcp({ server: "plurnk", tool: "edit", aside: "...", arguments: { path: ${JSON.stringify(address)}, range: "@start,@end", text: "..." } })`,
                    retryable: false,
                },
            );
        }
        if (channelExists) {
            const edits = statements.map((candidate) => ({
                marker: candidate.lineMarker!,
                body: candidate.body ?? "",
            }));
            const result = Slicer.lineMarkerEditBatch(originalContent, edits);
            if (result.status !== 200) {
                return Results.assert({
                    ...result,
                    entryId: existingEntryId,
                    channel: targetChannel,
                });
            }
            newContent = result.result ?? "";
            scopeNormalizations = result.scopeNormalizations;
            merges = result.merges;
            appliedEdits = result.applied;
        } else {
            if (statements.length !== 1) {
                return failure(
                    "creation-batch-conflict",
                    409,
                    "Multiple edit operations attempted to create the same entry.",
                    { entryId: null, channel: targetChannel },
                    {
                        retryable: false,
                    },
                );
            }
            newContent = statement.body ?? "";
        }

        // 304 no-op (SPEC {§edit}): an existing entry whose write would change nothing.
        // Mirrors a scoped KILL's idempotence; hands the
        // model a "you already did this" signal instead of a phantom 200 it can't
        // distinguish from a real update.
        if (channelExists && newContent === originalContent) {
            return {
                status: 304,
                entryId: existingEntryId,
                channel: targetChannel,
                detail: EDIT_NOOP_DETAIL,
                ...(scopeNormalizations === undefined ? {} : { scopeNormalizations }),
            };  // {§edit} — teaching rides the receipt, not the hot path (#342)
        }

        const formatError = await new DbProjectionCaps(ctx).validateContent(
            newContent,
            effectiveMimetype,
            channelExists ? originalContent : null,
        );
        if (formatError !== null) {
            return failure(
                "edit-format-invalid",
                422,
                `The edit produces invalid ${effectiveMimetype}: ${formatError}`,
                { entryId: existingEntryId, channel: targetChannel },
                { mimetype: effectiveMimetype, retryable: false },
            );
        }

        let entryId: number;
        let createdNow: boolean;
        if (existing === undefined) {
            const row = await db.ops_insert_workspace_entry_if_absent.get<{ id: number }>({
                workspace_id: workspaceId,
                scheme,
                authority,
                pathname,
            });
            if (row === undefined) {
                return EditCollision.result(
                    precondition?.identity ?? EntryManifest.toPath(scheme, authority, pathname),
                    { entryId: null, channel: targetChannel },
                );
            }
            entryId = row.id;
            createdNow = true;
        } else {
            entryId = existing.id;
            createdNow = false;
        }

        if (ctx.weigh === undefined) throw new Error("editWorkspaceEntry: ctx.weigh is required for token accounting");
        const write = {
            entry_id: entryId,
            name: targetChannel,
            content: newContent,
            mimetype: effectiveMimetype,
            weight: ctx.weigh(newContent),
            content_hash: contentHash(newContent),
        };
        let landed: { name: string } | undefined;
        try {
            landed = channel === undefined
                ? await db.ops_insert_channel_if_absent.get<{ name: string }>(write)
                : await db.ops_update_channel_if_content.get<{ name: string }>({
                    ...write,
                    expected_content: originalContent,
                });
        } catch (error) {
            if (isSqliteTooBig(error)) {
                if (createdNow) await db.crud_delete_empty_entry.run({ entry_id: entryId });
                return failure(
                    "entry-content-limit",
                    413,
                    "Edited content exceeds the maximum entry size.",
                    { entryId: existingEntryId, channel: targetChannel },
                    { retryable: false },
                );
            }
            throw error;
        }
        if (landed === undefined) {
            return EditCollision.result(
                precondition?.identity ?? EntryManifest.toPath(scheme, authority, pathname),
                { entryId, channel: targetChannel },
            );
        }
        // EDIT writes exactly the one resolved channel — {§channels} —
        // and its derived `readable` sibling follows a source write ({§channel-selection}).
        // Search derivation is not a write concern; SearchIndex attaches before the next model execution.
        await EntryReadable.sync(ctx, entryId, targetChannel, defaultChannel, newContent, effectiveMimetype);
        if (scheme === "workspace" && ctx.entryChangedNotify !== undefined) {
            const actor = ctx.writer === "client" ? normalizeEntryChangeActor(ctx.client?.actor) : undefined;
            ctx.entryChangedNotify({
                workspaceId,
                target: renderAddress({ scheme, authority, pathname }),
                channel: targetChannel,
                source: ctx.writer,
                event: ctx.entryEventOverride ?? (createdNow || !channelExists ? "create" : "write"),
                revision: await entryChannelRevision(newContent, effectiveMimetype, ctx.mimetypes),
                ...(actor === undefined ? {} : { actor }),
            });
        }

        // {§edit-result-receipt-projection} — the same identity the READ projector hashes with.
        const receiptIdentity = EntryManifest.channelPath({ scheme, authority, pathname }, targetChannel ?? "", defaultChannel);
        const receiptEdits = !channelExists
            ? [{ marker: { marks: [1, -1] as [number, number] }, body: newContent }]
            : (appliedEdits ?? statements.map((candidate) => ({ marker: candidate.lineMarker!, body: candidate.body ?? "" })));
        const parseIssues = await new DbProjectionCaps(ctx).parseIssueTransition(
            channelExists ? originalContent : null,
            newContent,
            effectiveMimetype,
        );
        return {
            status: createdNow ? 201 : 200,
            entryId,
            channel: targetChannel,
            editReceipt: editReceipt(originalContent, newContent, receiptEdits, parseIssues, receiptIdentity, patternEdit ? { boundaryOnly: true } : undefined),
            ...(scopeNormalizations === undefined ? {} : { scopeNormalizations }),
            ...(merges === undefined ? {} : { merges }),
        };  // {§edit}
    }

    // Delete the exact workspace resource; its channels follow by CASCADE. 404 when absent.
    static async deleteWorkspaceEntry(statement: { target: ResolvedEditStatement["target"] }, ctx: PlurnkSchemeContext, manifest: SchemeManifest): Promise<SchemeResultBase> {
        if (statement.target === null) {
            return Results.failure(
                `scheme:${manifest.name}`,
                "delete-target-required",
                400,
                "kill requires a target path.",
                {},
                {
                    retryable: false,
                },
            );
        }
        const { db, workspaceId } = ctx;
        const { authority, pathname } = EntryOps.#coordinateOf(statement, manifest);
        const fragment = EntryOps.#fragmentOf(statement);
        const existing = await db.crud_find_workspace_entry.get<{ id: number }>({ workspace_id: workspaceId, scheme: manifest.name, authority, pathname });
        if (existing === undefined) {
            return Results.failure(
                `scheme:${manifest.name}`,
                "entry-not-found",
                404,
                missDetail(manifest.name, EntryManifest.toPath(manifest.name, authority, pathname)),
                {},
                missExtensions(manifest.name, EntryManifest.toPath(manifest.name, authority, pathname)),
            );
        }
        // A `#channel` fragment names one channel to delete; the entry and its siblings remain.
        if (fragment !== null) {
            const deleted = await db.crud_delete_channel.get<{ name: string }>({ entry_id: existing.id, name: fragment });
            if (deleted === undefined) {
                return Results.failure(
                    `scheme:${manifest.name}`,
                    "channel-not-found",
                    404,
                    `No channel named #${fragment} exists at ${EntryManifest.toPath(manifest.name, authority, pathname)}.`,
                    {},
                    { target: EntryManifest.toPath(manifest.name, authority, pathname), channel: fragment },
                );
            }
            if (!EntryReadable.isDerived(fragment) && fragment === manifest.defaultChannel) {
                await db.crud_delete_readable_channel.run({ entry_id: existing.id });
            }
            if (manifest.name === "workspace" && ctx.entryChangedNotify !== undefined) {
                const actor = ctx.writer === "client" ? normalizeEntryChangeActor(ctx.client?.actor) : undefined;
                ctx.entryChangedNotify({
                    workspaceId,
                    target: renderAddress({ scheme: manifest.name, authority, pathname }),
                    channel: fragment,
                    source: ctx.writer,
                    event: ctx.entryEventOverride ?? "delete",
                    revision: null,
                    ...(actor === undefined ? {} : { actor }),
                });
            }
            return { status: 200 };
        }
        await db.crud_delete_entry.run({ entry_id: existing.id });
        if (manifest.name === "workspace" && ctx.entryChangedNotify !== undefined) {
            const actor = ctx.writer === "client" ? normalizeEntryChangeActor(ctx.client?.actor) : undefined;
            ctx.entryChangedNotify({
                workspaceId,
                target: renderAddress({ scheme: manifest.name, authority, pathname }),
                source: ctx.writer,
                event: ctx.entryEventOverride ?? "delete",
                revision: null,
                ...(actor === undefined ? {} : { actor }),
            });
        }
        return { status: 200 };
    }

    static async readWorkspaceEntry(
        statement: ReadStatement,
        ctx: PlurnkSchemeContext,
        manifest: SchemeManifest,
        address: ReadAddress | null,
        publishesLineAnchors: boolean,
        bytes?: ByteSource,
    ): Promise<ReadResult> {
        const failure = (
            code: string,
            status: number,
            detail: string,
            fields: Pick<ReadResult, "content" | "mimetype" | "channel">,
            extensions: Readonly<Record<string, unknown>> = {},
        ): ReadResult => Results.failure(`scheme:${manifest.name}`, code, status, detail, fields, extensions);
        if (statement.target === null) {
            return failure(
                "read-target-required",
                400,
                "read requires a target path.",
                { content: null, mimetype: null, channel: null },
                {
                    retryable: false,
                },
            );
        }
        if (address === null) throw new Error("READ target reached storage without a bound entry principal");

        // Scope by the manifest's persisted entries.scheme (storedScheme; absent →
        // name). File persists under the reserved 'file' scheme ({§db-migrations}).
        const scheme = EntryCrud.identityScheme(manifest);

        const authoredCoordinate = EntryOps.#coordinateOf(statement, manifest);
        const coordinate = {
            authority: address.authority ?? authoredCoordinate.authority,
            pathname: address.pathname ?? authoredCoordinate.pathname,
        };
        const { authority, pathname } = coordinate;
        const selectedChannel = statement.target.fragment ?? manifest.defaultChannel;
        const projectRoot = scheme === "file" ? await FileAddress.projectRoot(ctx) : null;
        const path = EntryManifest.toPath(scheme, authority, pathname, projectRoot);
        const identity = EntryManifest.channelPath({ scheme, authority, pathname }, selectedChannel, manifest.defaultChannel, projectRoot);
        const visible = (scheme === "mcp" || scheme === "plurnk" || scheme === "workspace") && ctx.referenceVisibility !== undefined
            ? await ctx.referenceVisibility(scheme)
            : undefined;
        let storedMeta = visible !== undefined && !visible(pathname)
            ? { status: 404, entryId: null, channels: {} }
            : await EntryCrud.readEntryMeta({ authority, pathname }, ctx, scheme);
        if (
            storedMeta.entryId !== null
            && scheme === "file"
            && Object.keys(storedMeta.channels).length === 0
            && projectRoot !== null
            && ctx.mimetypes !== undefined
            && ctx.weigh !== undefined
        ) {
            await MembershipMaterialization.materializeMember(pathname, projectRoot, ctx, new Map());
            storedMeta = await EntryCrud.readEntryMeta({ authority, pathname }, ctx, scheme);
        }
        // {§read} + {§fs-namespace} — ENOENT carries its fact, the RESOLVED name in wire
        // canon: the model distinguishes wrong-address from wrong-range by the strings alone.
        if (storedMeta.entryId === null || (scheme === "file" && Object.keys(storedMeta.channels).length === 0)) {
            const extensions = missExtensions(scheme, path);
            const recovery = storedMeta.problem?.recovery;
            return failure(
                "entry-not-found",
                404,
                missDetail(scheme, path),
                { content: null, mimetype: null, channel: null },
                recovery === undefined ? extensions : { ...extensions, recovery },
            );
        }

        const selectedMeta = Object.hasOwn(storedMeta.channels, selectedChannel)
            ? storedMeta.channels[selectedChannel]
            : undefined;
        const isBytesView = selectedChannel === ByteView.CHANNEL && !Object.hasOwn(manifest.channels, selectedChannel);

        // {§stream} Fast windowed read over segmented streams without full-stream concatenation.
        if (
            !isBytesView
            && selectedMeta !== undefined
            && selectedMeta.segmented === 1
            && !publishesLineAnchors
            && statement.matcher === null
            && !(await MimetypeBinary.isBinaryMimetype(selectedMeta.mimetype, ctx.mimetypes))
        ) {
            if (LineAnchors.hasAnchor(statement.lineMarker)) {
                return failure(
                    "line-anchor-unsupported",
                    400,
                    `The representation at ${path} does not publish line anchors.`,
                    { content: null, mimetype: null, channel: selectedChannel === "" ? null : selectedChannel },
                    {
                        target: path,
                        retryable: false,
                    },
                );
            }
            const rawMarker = statement.lineMarker as LineMarker | null;
            const normalization = rawMarker === null ? undefined : Slicer.readScope(rawMarker);
            const effectiveMarker: LineMarker | null = normalization === undefined
                ? rawMarker
                : { marks: [normalization.canonical[0], normalization.canonical[1]] };
            const streamPointer = typeof storedMeta.attributes?.stream === "string" ? storedMeta.attributes.stream : null;
            const resolved = await ChannelSegments.readSlice(ctx.db, {
                entryId: storedMeta.entryId,
                channel: selectedChannel,
                firstLine: selectedMeta.firstLine,
                lines: selectedMeta.lines,
                mimetype: selectedMeta.mimetype,
                lineMarker: effectiveMarker,
                previewDirection: selectedMeta.state === "passive" ? "tail" : "head",
                allowPastEndEmpty: streamPointer === null,
            });
            if (resolved.status >= 400) {
                if (resolved.problem !== undefined) {
                    return Results.assertReadResult({
                        ...resolved,
                        ...(resolved.status === 416 && streamPointer !== null
                            ? { problem: { ...resolved.problem, stream: streamPointer } }
                            : {}),
                        content: null,
                        channel: selectedChannel === "" ? null : selectedChannel,
                    });
                }
                return failure(
                    resolved.status === 416 ? "range-not-satisfiable" : "read-resolution-failed",
                    resolved.status,
                    resolved.reason ?? `Read failed with status ${resolved.status}.`,
                    { content: null, mimetype: resolved.mimetype, channel: selectedChannel === "" ? null : selectedChannel },
                    resolved.range === undefined ? {} : { range: resolved.range, stage: "projection" },
                );
            }
            const siblings = ctx.weigh === undefined
                ? []
                : Object.entries(storedMeta.channels)
                    .filter(([name]) => name !== selectedChannel)
                    .map(([name, ch]) => [`#${name}`, ch.weight] as const);
            const isStream = manifest.channels[selectedChannel] === "text/stream"
                || selectedMeta.state === "active"
                || selectedMeta.state === "passive";
            const contentDelivered = isStream && typeof resolved.content === "string" && resolved.content.length > 0;
            const liveness = selectedMeta.state === "static"
                ? {}
                : { terminal: selectedMeta.state !== "active" && selectedMeta.state !== "passive" };
            const range = normalization !== undefined && resolved.range !== undefined
                ? { ...resolved.range, requested: [0, normalization.requested[1]] as [number, number] }
                : resolved.range;
            const normList: ReadonlyArray<ScopeNormalization> | undefined = normalization === undefined
                ? resolved.scopeNormalizations
                : [normalization, ...(resolved.scopeNormalizations ?? [])];
            const baseResult: AnchoredReadResult = {
                ...resolved,
                ...(range === undefined ? {} : { range }),
                ...(normList === undefined ? {} : { scopeNormalizations: normList }),
                channel: selectedChannel === "" ? null : selectedChannel,
                ...(resolved.mimetype === selectedMeta.mimetype ? {} : { sourceMimetype: selectedMeta.mimetype }),
                ...(siblings.length === 0 ? {} : { channels: Object.fromEntries(siblings) }),
                ...liveness,
                lineAnchorIdentity: identity,
            };
            const producerResult = selectedMeta.producerResult;
            return producerResult === undefined || (producerResult.status >= 400 && contentDelivered)
                ? baseResult
                : { ...Results.assertReadResult({ ...producerResult, ...baseResult, status: producerResult.status }), lineAnchorIdentity: identity };
        }

        // Hydrate full channel representation for non-segmented channels, binary views, or matcher reads.
        const hydratedChannels: StoredEntryData["channels"] = {};
        for (const [name, meta] of Object.entries(storedMeta.channels)) {
            const rawContent = meta.segmented === 1
                ? await ChannelSegments.readRetainedContent(ctx.db, storedMeta.entryId, name)
                : (meta.content ?? "");
            const filtered = visible !== undefined && (pathname.endsWith(".md") || pathname.endsWith(".json"))
                ? await ToolResources.filterDocumentForVisibleTools(pathname, rawContent, visible)
                : rawContent;
            hydratedChannels[name] = {
                content: filtered,
                mimetype: meta.mimetype,
                state: meta.state,
                ...(meta.producerResult === undefined ? {} : { producerResult: meta.producerResult }),
            };
        }
        const representation: StoredEntryData = {
            channels: hydratedChannels,
            ...(storedMeta.attributes === undefined ? {} : { attributes: storedMeta.attributes }),
        };

        // {§stream} Shift pattern-read coordinates on rotated segmented streams (`firstLine > 1`) into monotonic stream lines.
        if (selectedMeta !== undefined && selectedMeta.segmented === 1 && selectedMeta.firstLine > 1 && statement.matcher !== null) {
            const shift = selectedMeta.firstLine - 1;
            const total = ChannelSegments.monotonicExtent(selectedMeta.firstLine, selectedMeta.lines);
            let localStatement = statement;
            if (statement.lineMarker !== null && !LineAnchors.hasAnchor(statement.lineMarker)) {
                const rawMarker = statement.lineMarker as LineMarker;
                const norm = Slicer.readScope(rawMarker);
                const canonicalMarker: LineMarker = norm === undefined
                    ? rawMarker
                    : { marks: [norm.canonical[0], norm.canonical[1]] };
                if (canonicalMarker.marks.length === 1 || canonicalMarker.marks.length === 2) {
                    const win = Slicer.window(canonicalMarker, total, "line");
                    if (win.status === 416) {
                        return Results.assertReadResult({
                            ...win,
                            content: null,
                            mimetype: selectedMeta.mimetype,
                            channel: selectedChannel === "" ? null : selectedChannel,
                        });
                    }
                    if (win.start !== null && win.start !== undefined && win.start < selectedMeta.firstLine) {
                        const rotated = await ChannelSegments.readSlice(ctx.db, {
                            entryId: storedMeta.entryId,
                            channel: selectedChannel,
                            firstLine: selectedMeta.firstLine,
                            lines: selectedMeta.lines,
                            mimetype: selectedMeta.mimetype,
                            lineMarker: canonicalMarker,
                        });
                        return Results.assertReadResult({
                            ...rotated,
                            content: null,
                            channel: selectedChannel === "" ? null : selectedChannel,
                        });
                    }
                    if (win.start !== null && win.start !== undefined && win.end !== null && win.end !== undefined) {
                        localStatement = { ...statement, lineMarker: { marks: [win.start - shift, win.end - shift] } };
                    }
                }
            }
            const projected = await ReadProjector.project({
                statement: localStatement,
                manifest: { ...manifest, name: scheme },
                publishesLineAnchors,
                target: path,
                identity,
                representation,
                context: ctx,
                mimetypes: ctx.mimetypes,
                ...(ctx.weigh === undefined ? {} : { weigh: ctx.weigh }),
                retainNative: (content) => NativeContent.retain(ctx.db, content),
            });
            if (projected.status >= 400) return projected;
            const shiftRegion = (reg: TextRegion | undefined): TextRegion | undefined =>
                reg === undefined ? undefined : { ...reg, startLine: reg.startLine + shift, endLine: reg.endLine + shift };
            const shiftedMatches: ReadonlyArray<MatchEvidence> | undefined = projected.matches?.map((m) => ({
                ...m,
                ...(m.region === undefined ? {} : { region: shiftRegion(m.region)! }),
                ...(m.enclosingRegion === undefined ? {} : { enclosingRegion: shiftRegion(m.enclosingRegion)! }),
            }));
            const shiftedRange: RangeExtent | undefined = projected.range === undefined
                ? undefined
                : {
                    ...projected.range,
                    total: projected.range.unit === "line" ? total : projected.range.total,
                    requested: statement.lineMarker !== null
                        && (statement.lineMarker.marks.length === 1 || statement.lineMarker.marks.length === 2)
                        && typeof statement.lineMarker.marks[0] === "number"
                        ? [
                            statement.lineMarker.marks[0],
                            typeof statement.lineMarker.marks[1] === "number" ? statement.lineMarker.marks[1] : statement.lineMarker.marks[0],
                        ]
                        : [projected.range.requested[0] + shift, projected.range.requested[1] + shift],
                    ...(projected.range.returned === undefined
                        ? {}
                        : { returned: [projected.range.returned[0] + shift, projected.range.returned[1] + shift] as [number, number] }),
                };
            return {
                ...projected,
                ...(projected.startLine === undefined || projected.startLine === null
                    ? {}
                    : { startLine: projected.startLine + shift }),
                ...(projected.region === undefined ? {} : { region: shiftRegion(projected.region)! }),
                ...(shiftedRange === undefined ? {} : { range: shiftedRange }),
                ...(shiftedMatches === undefined ? {} : { matches: shiftedMatches }),
            };
        }

        // {§binary-parity} — a DB entry keeps binary bytes base64 in its default channel content; when
        // the scheme supplied no byte source, recover one from that content so the byte view and #bytes
        // read exactly as a File member's do. A text channel is left as text.
        const effectiveBytes = bytes ?? await EntryCrud.storedByteSource(representation, manifest.defaultChannel, ctx.mimetypes);
        return ReadProjector.project({
            statement,
            manifest: { ...manifest, name: scheme },
            publishesLineAnchors,
            target: path,
            identity,
            representation,
            context: ctx,
            mimetypes: ctx.mimetypes,
            ...(ctx.weigh === undefined ? {} : { weigh: ctx.weigh }),
            ...(effectiveBytes === undefined ? {} : { bytes: effectiveBytes }),
            retainNative: (content) => NativeContent.retain(ctx.db, content),
        });
    }
}
