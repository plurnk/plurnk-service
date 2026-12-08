// The entry catalog ({§packet}) — the complete, unranked directory for
// one addressed owner. Recursive FIND serves it recursively; shallow FIND projects it as
// a one-level map in _entry-find. An omitted owner selects the shared commons.
// Each item is a non-empty, default-first array of addressable channels.
// Search indexing is owned separately by SearchIndex.

import type { PlurnkSchemeContext } from "../core/scheme-types.ts";
import { PathSyntax } from "@plurnk/plurnk-contracts";
import type {
    EntryCatalogChannel,
    EntryCatalogDefaultChannel,
    EntryStreamLifecycle,
} from "@plurnk/plurnk-schemes";
import { entryAddress } from "../core/plurnk-uri.ts";
import { Knob } from "@plurnk/plurnk-meta";
import FileAddress from "../core/FileAddress.ts";

type ManifestRow = {
    entry_id: number;
    scheme: string;
    authority: string;
    pathname: string;
    channel: string;
    default_channel: string;
    lines: number;
    mimetype: string;
    source_mimetype: string | null;
    weight: number;
    subscription_id: number | null;
    seconds: number | null;
    close_status: number | null;
    deep_hash: string | null;
    parse_issues: number | null;
    summary: string | null;
};

type StreamLifecycle = EntryStreamLifecycle;
export type CatalogChannel = EntryCatalogChannel;
export type CatalogDefaultChannel = EntryCatalogDefaultChannel;

export type CatalogEntry = [CatalogDefaultChannel, ...CatalogChannel[]];

type CatalogEntryState = {
    path: string;
    defaultChannel: string;
    stream?: StreamLifecycle;
    channels: CatalogChannel[];
};

export default class EntryManifest {
    // {§find} — prose is clipped so a row stays one line of orientation; a runtime
    // invocation witness or server tool-menu summary (`mcp:///<server>.md` / `Tools: ...`) is shown whole.
    static catalogAside(value: string | null, scheme: string, pathname: string): string | undefined {
        if (value === null) return undefined;
        if (
            value.startsWith("await ")
            || value.startsWith("plurnk.")
            || value.startsWith("mcp.")
            || (scheme === "mcp" && pathname.endsWith(".md") && !pathname.slice(1).includes("/"))
            || /(?:^| )Tools: [^\n]+\.$/u.test(value)
        ) {
            return value.replaceAll("\\n", "\n");
        }
        const points = Array.from(value);
        const shown = EntryManifest.summaryCodePoints();
        return points.length <= shown
            ? value
            : `${points.slice(0, shown - 1).join("")}…`;
    }

    // {§find} — the catalog shows a prose summary whole up to this many code points.
    static summaryCodePoints(): number { return Knob.integer("PLURNK_SERVICE_CATALOG_SUMMARY_CHARS", 1); }

    static toPath(scheme: string, authority: string, pathname: string, projectRoot: string | null = null): string {
        return entryAddress(scheme, authority, pathname, projectRoot);
    }

    // {§line-anchors}: default-channel aliases share the same canonical identity.
    static channelPath(address: { scheme: string; authority: string; pathname: string }, channel: string, defaultChannel: string, projectRoot: string | null = null): string {
        const base = EntryManifest.toPath(address.scheme, address.authority, address.pathname, projectRoot);
        return channel === defaultChannel ? base : `${base}#${PathSyntax.escapeTarget(channel)}`;
    }

    static async catalogRowsFor(
        ctx: PlurnkSchemeContext,
        schemeFilter?: string,
        authorityFilter?: string,
    ): Promise<CatalogEntry[]> {
        const { db, workspaceId } = ctx;
        // Weight and extent are stored beside the content ({§tokenomics}):
        // the listing never hydrates a body.
        const rows = await db.engine_list_catalog_entries.all<ManifestRow>({
            workspace_id: workspaceId,
            scheme: schemeFilter ?? null,
            authority: authorityFilter ?? null,
        });
        const byEntry = new Map<string, CatalogEntryState>();
        const projectRoot = rows.some(({ scheme }) => scheme === "file") ? await FileAddress.projectRoot(ctx) : null;
        for (const row of rows) {
            const path = EntryManifest.toPath(row.scheme, row.authority, row.pathname, projectRoot);
            let entry = byEntry.get(path);
            if (entry === undefined) {
                entry = {
                    path,
                    defaultChannel: row.default_channel,
                    channels: [],
                };
                byEntry.set(path, entry);
            }
            if (row.subscription_id !== null && entry.stream === undefined) {
                if (row.close_status === null) {
                    if (row.seconds === null) throw new Error(`active subscription ${row.subscription_id} has no age`);
                    entry.stream = { state: "active", seconds: row.seconds };
                } else {
                    entry.stream = {
                        state: row.close_status === 499
                            ? "killed"
                            : row.close_status >= 400 ? "failed" : "closed",
                        status: row.close_status,
                    };
                }
            }
            const channelPath = row.channel === entry.defaultChannel
                ? entry.path
                : `${entry.path}#${PathSyntax.escapeTarget(row.channel)}`;
            const aside = EntryManifest.catalogAside(row.summary, row.scheme, row.pathname);
            const sourceMimetype = row.channel === entry.defaultChannel
                && row.source_mimetype !== null
                && row.source_mimetype !== row.mimetype
                ? row.source_mimetype
                : undefined;
            entry.channels.push({
                path: channelPath,
                mimetype: row.mimetype,
                ...(sourceMimetype === undefined ? {} : { sourceMimetype }),
                weight: row.weight,
                lines: row.lines,
                ...(aside === undefined ? {} : { aside }),
                ...(row.parse_issues !== null
                    ? { parseIssues: row.parse_issues }
                    : {}),
            });
        }
        return [...byEntry.values()].map(({ path, defaultChannel, stream, channels }) => {
            const defaultIndex = channels.findIndex((channel) => channel.path === path);
            if (defaultIndex === -1) {
                throw new Error(`catalog entry ${JSON.stringify(path)} has no ${JSON.stringify(defaultChannel)} default channel`);
            }
            const defaultItem = channels[defaultIndex];
            const primary: CatalogDefaultChannel = stream === undefined ? defaultItem : { ...defaultItem, stream };
            return [
                primary,
                ...channels.slice(0, defaultIndex),
                ...channels.slice(defaultIndex + 1),
            ];
        });
    }
}
