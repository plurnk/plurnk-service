// Shared CRUD primitives for entry-bearing schemes.
// Per SPEC {§scheme-manifest} — uniform read/write/delete that the engine drives for
// cross-scheme orchestration of COPY/MOVE/KILL.

import { extractActor, isDefaultExteriorActor, isRecord, sanitizeActorDisplayName } from "@plurnk/plurnk-contracts";
import { contentHash } from "../sql/content-hash.ts";
import EntryReadable from "./_entry-readable.ts";
import type { PlurnkSchemeContext } from "./scheme-types.ts";
import type { ByteSource } from "../content/byte-view.ts";
import type { ChannelProducerResult, ChannelState, EntryCoordinate, EntryData, StoredEntryData } from "@plurnk/plurnk-schemes";
export type { EntryData } from "@plurnk/plurnk-schemes";
import { entryAddress, missDetail, missExtensions, renderAddress } from "../sql/plurnk-uri.ts";
import Results, { type SchemeResultBase } from "../sql/results.ts";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import MimetypeBinary from "../content/mimetype-binary.ts";
import FileAddress from "../sql/FileAddress.ts";
import ChannelWrite from "./ChannelWrite.ts";
import { isSqliteTooBig } from "./file-materialization.ts";


export interface ReadEntryResult extends SchemeResultBase {
    entry: StoredEntryData | null;
    readonly fileRevision?: string;
}

interface StoredChannelMeta {
    readonly segmented: 0 | 1;
    readonly firstLine: number;
    readonly lines: number;
    readonly retainedBytes: number;
    readonly content: string | null;
    readonly mimetype: string;
    readonly weight: number;
    readonly state: ChannelState;
    readonly producerResult?: ChannelProducerResult;
}

export interface ReadEntryMetaResult extends SchemeResultBase {
    readonly entryId: number | null;
    readonly channels: Readonly<Record<string, StoredChannelMeta>>;
    readonly attributes?: Readonly<Record<string, unknown>>;
    readonly fileRevision?: string;
}

export interface WriteEntryResult extends SchemeResultBase {
    created: boolean;
    entryId: number | null;
    // 202 proposal: a write INTO file:/// is a disk write under {§membership} review —
    // carries the udiff for the client + the applyResolution inputs. Absent for
    // synchronous entry schemes.
    body?: string;
    attrs?: object;
}

export interface DeleteEntryResult extends SchemeResultBase {
    // A host-effecting delete (file) returns 202 to PROPOSE for review; attrs carry the target so
    // applyResolution can unlink on accept. Internal entry deletes execute inline (200).
    attrs?: object;
}

export const normalizeEntryChangeActor = (raw: string | undefined): string | undefined => {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    if (trimmed.includes("://")) return extractActor(trimmed);
    if (isDefaultExteriorActor(trimmed) || trimmed === "_plurnk") return undefined;
    return sanitizeActorDisplayName(trimmed);
};

export const entryChannelWireBytes = async (
    content: string,
    mimetype: string,
    mimetypes?: Mimetypes,
): Promise<Buffer> =>
    (await MimetypeBinary.isBinaryMimetype(mimetype, mimetypes))
        ? Buffer.from(content, "base64")
        : Buffer.from(content, "utf8");

export const entryChannelRevision = async (
    content: string,
    mimetype: string,
    mimetypes?: Mimetypes,
): Promise<string> => contentHash(await entryChannelWireBytes(content, mimetype, mimetypes));

export default class EntryCrud {
    // {§db-migrations} — the non-null identity scheme persisted by a manifest.
    static identityScheme(manifest: { name: string; storedScheme?: string }): string {
        return manifest.storedScheme ?? manifest.name;
    }

    // {§binary-parity} — a DB entry stores a binary channel's bytes base64 in its TEXT content
    // ({§binary-parity}); this turns that stored content back into the byte supplier the read projector and
    // COPY/MOVE source-select consume exactly as they consume a File member's on-disk bytes. Decoded once.
    static contentByteSource(content: string): ByteSource {
        const bytes = Buffer.from(content, "base64");
        return {
            size: async () => bytes.byteLength,
            read: async (start, end) => bytes.subarray(start - 1, end),
        };
    }

    static async storedByteSource(entry: { channels: Readonly<Record<string, { content: string; mimetype: string }>> }, channel: string, mimetypes: Mimetypes | undefined): Promise<ByteSource | undefined> {
        const selected = entry.channels[channel];
        // {§binary-parity} Empty base64 is a zero-byte source; acquisition outcomes live on the channel.
        return selected !== undefined && await MimetypeBinary.isBinaryMimetype(selected.mimetype, mimetypes)
            ? EntryCrud.contentByteSource(selected.content)
            : undefined;
    }

    static async execNearMiss(
        core: { readonly db: Parameters<typeof ChannelWrite.execAddressesAt>[0]; readonly workspaceId: number },
        pathname: string,
    ): Promise<string | undefined> {
        const match = /^(?:\/[^/]+)?\/([0-9a-f]{8})(?:\/([A-Za-z0-9_.-]+))?$/u.exec(pathname);
        if (match === null) return undefined;
        const streamId = match[1];
        const channelSuffix = match[2];
        const addresses = await ChannelWrite.execAddressesAt(core.db, { workspaceId: core.workspaceId, authority: "", streamId });
        if (addresses.length === 0) return undefined;
        if (channelSuffix === undefined) {
            return `The execution ${streamId} is ${addresses.map((address) => `\`${address}\``).join(", ")}.`;
        }
        return `The execution ${streamId} is ${addresses.map((address) => `\`${address}\``).join(", ")}; address channel #${channelSuffix} as ${addresses.map((address) => `\`${address}#${channelSuffix}\``).join(", ")}.`;
    }

    static async readEntry(coordinate: EntryCoordinate, ctx: PlurnkSchemeContext, scheme: string): Promise<ReadEntryResult> {
        const { db, workspaceId } = ctx;
        const { authority, pathname } = coordinate;
        const rows = await db.crud_read_entry.all<{
            id: number; attributes: string; name: string | null; content: string;
            mimetype: string; state: ChannelState; producer_result: string | null; synced_sig: string | null;
        }>({ workspace_id: workspaceId, scheme, authority, pathname });
        const entry = rows[0];
        if (entry === undefined) {
            const target = entryAddress(scheme, authority, pathname, scheme === "file" ? await FileAddress.projectRoot(ctx) : null);
            const extensions = missExtensions(scheme, target);
            const execRecovery = scheme === "exec"
                ? await EntryCrud.execNearMiss(ctx, pathname)
                : undefined;
            return Results.failure(
                `scheme:${scheme}`,
                "entry-not-found",
                404,
                missDetail(scheme, target),
                { entry: null },
                execRecovery === undefined ? extensions : { ...extensions, recovery: execRecovery },
            );
        }

        const channels: StoredEntryData["channels"] = {};
        for (const row of rows) {
            if (row.name === null) continue;
            channels[row.name] = {
                content: row.content,
                mimetype: row.mimetype,
                state: row.state,
                // {§db-migrations}: a stored result is chapter 5's; it is parsed, not re-asserted.
                ...(row.producer_result === null
                    ? {}
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- {§db-migrations}: a stored result is parsed, not re-asserted
                    : { producerResult: JSON.parse(row.producer_result) as ChannelProducerResult }),
            };
        }

        const attributes: unknown = JSON.parse(entry.attributes);
        if (!isRecord(attributes)) {
            throw new TypeError(`Entry ${entry.id} contains invalid attributes.`);
        }
        return {
            status: 200,
            ...(scheme === "file" && entry.synced_sig !== null ? { fileRevision: entry.synced_sig } : {}),
            entry: {
                channels,
                ...(Object.keys(attributes).length === 0
                    ? {}
                    : { attributes }),
            },
        };
    }

    static async readEntryMeta(coordinate: EntryCoordinate, ctx: PlurnkSchemeContext, scheme: string): Promise<ReadEntryMetaResult> {
        const { db, workspaceId } = ctx;
        const { authority, pathname } = coordinate;
        const rows = await db.crud_read_entry_meta.all<{
            id: number;
            attributes: string;
            synced_sig: string | null;
            name: string | null;
            segmented: 0 | 1 | null;
            first_line: number | null;
            lines: number | null;
            retained_bytes: number | null;
            content: string | null;
            mimetype: string | null;
            weight: number | null;
            state: ChannelState | null;
            producer_result: string | null;
        }>({ workspace_id: workspaceId, scheme, authority, pathname });
        const entry = rows[0];
        if (entry === undefined) {
            const target = entryAddress(scheme, authority, pathname, scheme === "file" ? await FileAddress.projectRoot(ctx) : null);
            const extensions = missExtensions(scheme, target);
            const execRecovery = scheme === "exec"
                ? await EntryCrud.execNearMiss(ctx, pathname)
                : undefined;
            return Results.failure(
                `scheme:${scheme}`,
                "entry-not-found",
                404,
                missDetail(scheme, target),
                { entryId: null, channels: {} },
                execRecovery === undefined ? extensions : { ...extensions, recovery: execRecovery },
            );
        }

        const channels: Record<string, StoredChannelMeta> = {};
        for (const row of rows) {
            if (row.name === null || row.mimetype === null || row.state === null) continue;
            channels[row.name] = {
                segmented: row.segmented ?? 0,
                firstLine: row.first_line ?? 1,
                lines: row.lines ?? 0,
                retainedBytes: row.retained_bytes ?? 0,
                content: row.content,
                mimetype: row.mimetype,
                weight: row.weight ?? 0,
                state: row.state,
                ...(row.producer_result === null
                    ? {}
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- {§db-migrations}: a stored result is parsed, not re-asserted
                    : { producerResult: JSON.parse(row.producer_result) as ChannelProducerResult }),
            };
        }

        const attributes: unknown = JSON.parse(entry.attributes);
        if (!isRecord(attributes)) {
            throw new TypeError(`Entry ${entry.id} contains invalid attributes.`);
        }
        return {
            status: 200,
            entryId: entry.id,
            ...(scheme === "file" && entry.synced_sig !== null ? { fileRevision: entry.synced_sig } : {}),
            channels,
            ...(Object.keys(attributes).length === 0 ? {} : { attributes }),
        };
    }

    static async writeEntry(coordinate: EntryCoordinate, entry: EntryData, ctx: PlurnkSchemeContext, scheme: string, representation: { defaultChannel?: string; output?: boolean; createOnly?: boolean; syncedSig?: string } = {}): Promise<WriteEntryResult> {
        const { db, workspaceId, weigh } = ctx;
        const { authority, pathname } = coordinate;
        if (weigh === undefined) throw new Error("writeEntry: ctx.weigh is required for curation-weight accounting");
        const defaultChannel = representation.defaultChannel ?? ctx.defaultChannelFor?.(scheme) ?? "body";
        if (defaultChannel.length === 0) {
            throw new Error(`writeEntry: ${scheme} representation has no default channel ${JSON.stringify(defaultChannel)}`);
        }
        const output = representation.output === true ? 1 : 0;
        const channels = await Promise.all(Object.entries(entry.channels).map(async ([name, data]) => ({
            name,
            data,
            producerResult: data.producerResult === undefined ? null : JSON.stringify(Results.assertChannelProducerResult(data.producerResult)),
            content: data.bytes === undefined ? data.content
                : await MimetypeBinary.isBinaryMimetype(data.mimetype, ctx.mimetypes)
                    ? Buffer.from(data.bytes).toString("base64")
                    : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data.bytes),
        })));
        let published: { id: number; created: 0 | 1 } | undefined;
        try {
            published = await db.crud_publish_entry.get<{ id: number; created: 0 | 1 }>({
                workspace_id: workspaceId, scheme, authority, pathname,
                attributes: entry.attributes === undefined ? null : JSON.stringify(entry.attributes),
                default_channel: defaultChannel, output,
                synced_sig: representation.syncedSig ?? null,
                create_only: representation.createOnly === true ? 1 : 0,
                channels: JSON.stringify(Object.fromEntries(channels.map(({ name, data, content, producerResult }) => [name, {
                    content, mimetype: data.mimetype, weight: weigh(content), content_hash: contentHash(content),
                    state: data.state ?? "static", producer_result: producerResult,
                }]))),
            });
        } catch (error) {
            if (isSqliteTooBig(error)) {
                return Results.failure(
                    `scheme:${scheme}`,
                    "entry-content-limit",
                    413,
                    "Entry channel content exceeds the maximum entry size.",
                    { created: false, entryId: null },
                    { retryable: false },
                );
            }
            throw error;
        }
        if (published === undefined) {
            if (representation.createOnly === true) return Results.failure(
                `scheme:${scheme}`, "entry-exists", 409,
                `An entry already exists at ${entryAddress(scheme, authority, pathname, scheme === "file" ? await FileAddress.projectRoot(ctx) : null)}.`,
                { created: false, entryId: null },
            );
            throw new Error("writeEntry: publication returned no row");
        }
        const created = published.created === 1;
        // {§channel-selection} — a text source channel lands with its projection beside it, unless
        // the writer supplied `readable` itself (a fetched page's curated Markdown carries its own
        // producer outcome and is the scheme's to own).
        const source = channels.find(({ name }) => name === defaultChannel);
        if (source !== undefined && source.data.bytes === undefined && ctx.mimetypes !== undefined
            && !Object.hasOwn(entry.channels, EntryReadable.CHANNEL)
            && !await MimetypeBinary.isBinaryMimetype(source.data.mimetype, ctx.mimetypes)) {
            await EntryReadable.sync(ctx, published.id, source.name, defaultChannel, source.content, source.data.mimetype);
        }
        if (scheme === "workspace" && ctx.entryChangedNotify !== undefined) {
            const preferredName =
                ctx.entryChangedChannel
                ?? (channels.length === 1 ? channels[0]?.name : undefined)
                ?? defaultChannel;
            const targetChannelObj = channels.find(({ name }) => name === preferredName) ?? channels[0];
            if (targetChannelObj !== undefined) {
                const revision = targetChannelObj.data.bytes !== undefined
                    ? contentHash(targetChannelObj.data.bytes)
                    : await entryChannelRevision(targetChannelObj.content, targetChannelObj.data.mimetype, ctx.mimetypes);
                const actor = ctx.writer === "client" ? normalizeEntryChangeActor(ctx.client?.actor) : undefined;
                ctx.entryChangedNotify({
                    workspaceId,
                    target: renderAddress({ scheme, authority, pathname }),
                    channel: targetChannelObj.name,
                    source: ctx.writer,
                    event: ctx.entryEventOverride ?? (created ? "create" : "write"),
                    revision,
                    ...(actor === undefined ? {} : { actor }),
                });
            }
        }
        return { status: created ? 201 : 200, created, entryId: published.id };
    }

    static async deleteEntry(coordinate: EntryCoordinate, ctx: PlurnkSchemeContext, scheme: string): Promise<DeleteEntryResult> {
        const { db, workspaceId } = ctx;
        const { authority, pathname } = coordinate;
        const existing = await db.crud_find_workspace_entry.get<{ id: number }>({ workspace_id: workspaceId, scheme, authority, pathname });
        if (existing === undefined) {
            const target = entryAddress(scheme, authority, pathname, scheme === "file" ? await FileAddress.projectRoot(ctx) : null);
            return Results.failure(
                `scheme:${scheme}`,
                "entry-not-found",
                404,
                missDetail(scheme, target),
                {},
                missExtensions(scheme, target),
            );
        }
        await db.crud_delete_entry.run({ entry_id: existing.id });
        // CASCADE on entry_channels per FK constraints.
        if (scheme === "workspace" && ctx.entryChangedNotify !== undefined) {
            const actor = ctx.writer === "client" ? normalizeEntryChangeActor(ctx.client?.actor) : undefined;
            ctx.entryChangedNotify({
                workspaceId,
                target: renderAddress({ scheme, authority, pathname }),
                source: ctx.writer,
                event: ctx.entryEventOverride ?? "delete",
                revision: null,
                ...(actor === undefined ? {} : { actor }),
            });
        }
        return { status: 200 };
    }

    static async deleteChannel(
        coordinate: EntryCoordinate,
        channel: string,
        ctx: PlurnkSchemeContext,
        scheme: string,
    ): Promise<DeleteEntryResult> {
        const { db, workspaceId } = ctx;
        const { authority, pathname } = coordinate;
        const existing = await db.crud_find_workspace_entry.get<{ id: number }>({
            workspace_id: workspaceId,

            scheme,
            authority,
            pathname,
        });
        if (existing === undefined) {
            const target = entryAddress(scheme, authority, pathname, scheme === "file" ? await FileAddress.projectRoot(ctx) : null);
            return Results.failure(
                `scheme:${scheme}`,
                "entry-not-found",
                404,
                missDetail(scheme, target),
                {},
                missExtensions(scheme, target),
            );
        }
        const deleted = await db.crud_delete_channel.get<{ name: string }>({
            entry_id: existing.id,
            name: channel,
        });
        // {§channel-selection} — a projection cannot outlive its source.
        if (deleted !== undefined && !EntryReadable.isDerived(channel)) {
            const defaultChannel = ctx.defaultChannelFor?.(scheme) ?? "body";
            if (channel === defaultChannel) await db.crud_delete_readable_channel.run({ entry_id: existing.id });
        }
        if (deleted === undefined) {
            const target = entryAddress(scheme, authority, pathname, scheme === "file" ? await FileAddress.projectRoot(ctx) : null);
            return Results.failure(
                `scheme:${scheme}`,
                "channel-not-found",
                404,
                `No channel named #${channel} exists at ${target}.`,
                {},
                {
                    target,
                    channel,
                },
            );
        }
        await db.crud_delete_empty_entry.run({ entry_id: existing.id });
        if (scheme === "workspace" && ctx.entryChangedNotify !== undefined) {
            const actor = ctx.writer === "client" ? normalizeEntryChangeActor(ctx.client?.actor) : undefined;
            ctx.entryChangedNotify({
                workspaceId,
                target: renderAddress({ scheme, authority, pathname }),
                channel,
                source: ctx.writer,
                event: ctx.entryEventOverride ?? "delete",
                revision: null,
                ...(actor === undefined ? {} : { actor }),
            });
        }
        return { status: 200 };
    }
}
