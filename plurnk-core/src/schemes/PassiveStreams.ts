// Producer-owned passive streams ({§stream}, {§env-delta}): durable segmented stream ingestion,
// dynamic read-only workspace scheme projection, and coalesced ambient deltas.
import {
    isRecord,
    PathSyntax,
    Validator,
    type ParsedPath,
    type PassiveStreamResult,
} from "@plurnk/plurnk-contracts";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import { parsePath } from "@plurnk/plurnk-parser";
import { PathMimetype, TEXT_PRIMITIVE_MIMETYPE, type EditReceipt } from "@plurnk/plurnk-schemes";
import ChannelSegments from "./ChannelSegments.ts";
import type { StreamEventNotify } from "./ChannelWrite.ts";
import { contentHash } from "../sql/content-hash.ts";
import { contentWeight } from "../sql/content-weight.ts";
import type { Db } from "../sql/Db.ts";
import { entryCoordinateOf, renderAddress } from "../sql/plurnk-uri.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import RuntimeSession from "../session/RuntimeSession.ts";
import type { SchemeManifest } from "./scheme-types.ts";
import type SchemeRegistry from "./SchemeRegistry.ts";

const PRODUCER_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]{0,30}$/u;

const RESERVED_NON_PASSIVE_SCHEMES = new Set<string>([
    "file",
    "session",
    "workspace",
    "exec",
    "log",
    "ops",
    "reasoning",
    "note",
    "plurnk",
    "mcp",
    "skill",
    "persona",
    "env",
    "storage",
    "schedule",
    "message",
    "http",
    "https",
    "ws",
    "wss",
    "sh",
    "js",
    "python3",
]);

export interface ParsedPassiveTarget {
    readonly parsed: Extract<ParsedPath, { readonly kind: "url" }>;
    readonly scheme: string;
    readonly authority: string;
    readonly pathname: string;
    readonly channel: string;
    readonly fragment: string | null;
    readonly canonicalTarget: string;
}

const passiveStreamFailure = (
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
): OperationFailureError =>
    new OperationFailureError(
        Results.failure("daemon:stream", code, status, detail, {}, { retryable: false, ...extensions }),
    );

const buildPassiveReceipt = (args: {
    readonly canonicalTarget: string;
    readonly firstLine: number;
    readonly before: number;
    readonly after: number;
    readonly retainedBytes: number;
    readonly mode: "append" | "replace";
}): EditReceipt => {
    const { canonicalTarget, firstLine, before, after, retainedBytes, mode } = args;
    const revision = contentHash(`${canonicalTarget}:${firstLine}:${after}:${retainedBytes}:${Date.now()}`);
    if (mode === "replace" || after < before) {
        return {
            revision,
            unit: "lines",
            before,
            after,
            effect: {
                requested: "1,-1",
                source: before === 0 ? "1,0" : `1,${before}`,
                result: after === 0 ? "1,0" : `1,${after}`,
                removed: before,
                inserted: after,
                context: "",
            },
        };
    }
    const inserted = Math.max(0, after - before);
    const resultSpan = after === before
        ? (after === 0 ? "1,0" : String(after))
        : after === before + 1
            ? String(after)
            : `${before + 1},${after}`;
    return {
        revision,
        unit: "lines",
        before,
        after,
        effect: {
            requested: "-1",
            source: before === 0 ? "1,0" : `${before + 1},${before}`,
            result: resultSpan,
            removed: 0,
            inserted,
            context: "",
        },
    };
};

export default class PassiveStreams {
    static isReservedNonPassiveScheme(scheme: string): boolean {
        return RESERVED_NON_PASSIVE_SCHEMES.has(scheme);
    }

    static parseTarget(rawTarget: string, schemes?: SchemeRegistry, workspaceId?: number): ParsedPassiveTarget {
        if (typeof rawTarget !== "string" || rawTarget.trim().length === 0) {
            throw passiveStreamFailure(
                "invalid-stream-target",
                400,
                "Passive stream target URI is required.",
                { stage: "stream-target" },
            );
        }
        let parsed: ParsedPath | null;
        try {
            parsed = parsePath(rawTarget);
        } catch {
            parsed = null;
        }
        if (parsed === null) {
            throw passiveStreamFailure(
                "invalid-stream-target",
                400,
                `Target '${rawTarget}' is not a valid passive stream URI.`,
                { target: rawTarget, stage: "stream-target" },
            );
        }
        if (parsed.kind !== "url" || !PRODUCER_SCHEME_PATTERN.test(parsed.scheme)) {
            throw passiveStreamFailure(
                "invalid-stream-target",
                400,
                `Target '${rawTarget}' must be a producer-scheme URI (e.g. '<scheme>:///path').`,
                {
                    target: rawTarget,
                    stage: "stream-target",
                    recovery: "Address passive streams under the producer's own scheme, such as 'telegram:///chats/123/messages.jsonl'.",
                },
            );
        }
        if (parsed.username !== null || parsed.password !== null) {
            throw passiveStreamFailure(
                "userinfo-not-allowed",
                400,
                "Passive stream target URL userinfo is not allowed.",
                { target: rawTarget, stage: "stream-target" },
            );
        }
        if (parsed.port !== null || parsed.query !== null) {
            throw passiveStreamFailure(
                "invalid-stream-target",
                400,
                "Passive stream target URL cannot include a port or query string.",
                { target: rawTarget, stage: "stream-target" },
            );
        }
        const scheme = parsed.scheme;
        if (
            PassiveStreams.isReservedNonPassiveScheme(scheme)
            || (schemes !== undefined && !schemes.allowsPassiveStreamScheme(scheme, workspaceId))
        ) {
            throw passiveStreamFailure(
                "scheme-not-passive-stream",
                400,
                `Scheme '${scheme}:' cannot host passive streams.`,
                {
                    target: rawTarget,
                    scheme,
                    stage: "stream-target",
                    recovery: "Publish passive streams under the producer's own scheme (e.g. 'telegram:///...'), not core or mutable storage schemes.",
                },
            );
        }
        const { authority, pathname } = entryCoordinateOf(parsed, "namespace");
        if (pathname.length === 0 || pathname === "/" || PathSyntax.hasGlob(pathname) || (parsed.hostname !== null && PathSyntax.hasGlob(parsed.hostname))) {
            throw passiveStreamFailure(
                "invalid-stream-target",
                400,
                `Passive stream target '${rawTarget}' requires a concrete non-root resource path without globs.`,
                { target: rawTarget, stage: "stream-target" },
            );
        }
        const fragment = parsed.fragment !== null && parsed.fragment.length > 0 ? parsed.fragment : null;
        const channel = fragment ?? "body";
        const base = renderAddress({ scheme, authority, pathname });
        const canonicalTarget = fragment !== null ? `${base}#${PathSyntax.escapeTarget(fragment)}` : base;
        return {
            parsed,
            scheme,
            authority,
            pathname,
            channel,
            fragment,
            canonicalTarget,
        };
    }

    static async listSchemes(db: Db, workspaceId: number): Promise<string[]> {
        const rows = await db.passive_stream_list_schemes.all<{ scheme: string }>({ workspace_id: workspaceId });
        return rows
            .map(({ scheme }) => scheme)
            .filter((scheme) => !PassiveStreams.isReservedNonPassiveScheme(scheme));
    }

    static async manifest(db: Db, workspaceId: number, target: ParsedPath | null): Promise<SchemeManifest | null> {
        if (target === null || target.kind !== "url") return null;
        const scheme = target.scheme;
        if (!PRODUCER_SCHEME_PATTERN.test(scheme) || PassiveStreams.isReservedNonPassiveScheme(scheme)) {
            return null;
        }
        const { authority, pathname } = entryCoordinateOf(target, "namespace");
        const lookupPathname = PathSyntax.hasGlob(pathname) || pathname.endsWith("/") || pathname === ""
            ? null
            : pathname;
        const rows = await db.passive_stream_scheme_describe.all<{
            pathname: string;
            default_channel: string;
            channel: string;
            mimetype: string;
            state: string;
        }>({
            workspace_id: workspaceId,
            scheme,
            authority,
            pathname: lookupPathname,
        });
        if (rows.length === 0 && lookupPathname !== null) {
            // Check whether ANY passive stream entry exists for this scheme in the workspace
            // so exact misses on a registered passive-stream scheme return 404 entry-not-found rather than 501 scheme-not-found!
            const anyInScheme = await db.passive_stream_scheme_describe.all<{
                pathname: string;
                default_channel: string;
                channel: string;
                mimetype: string;
                state: string;
            }>({
                workspace_id: workspaceId,
                scheme,
                authority: "",
                pathname: null,
            });
            if (anyInScheme.length === 0) return null;
            return {
                name: scheme,
                category: "data",
                authority: "namespace",
                channels: {},
                defaultChannel: "body",
                writableBy: [],
                modelVisible: true,
                folderScopes: true,
                textEditScopes: false,
                volatile: false,
            };
        }
        if (rows.length === 0) return null;
        const exact = lookupPathname !== null && rows.every((row) => row.pathname === lookupPathname);
        return {
            name: scheme,
            category: "data",
            authority: "namespace",
            channels: exact ? Object.fromEntries(rows.map((row) => [row.channel, row.mimetype])) : {},
            defaultChannel: exact ? rows[0].default_channel : "body",
            writableBy: [],
            modelVisible: true,
            folderScopes: true,
            textEditScopes: false,
            volatile: false,
        };
    }

    static async append(args: {
        readonly db: Db;
        readonly schemes?: SchemeRegistry;
        readonly mimetypes?: Mimetypes;
        readonly workspaceId: number;
        readonly target: string;
        readonly content: string;
        readonly mimetype?: string;
        readonly mode?: "append" | "replace";
        readonly sessionId?: number;
        readonly notify?: StreamEventNotify;
    }): Promise<PassiveStreamResult> {
        const { db, schemes, mimetypes, workspaceId, content, sessionId, notify } = args;
        const mode = args.mode ?? "append";
        if (mode !== "append" && mode !== "replace") {
            throw passiveStreamFailure(
                "invalid-input",
                400,
                `Passive stream mode must be 'append' or 'replace'; got ${JSON.stringify(args.mode)}.`,
                { field: "mode", stage: "input-validation" },
            );
        }
        if (typeof content !== "string" || !content.isWellFormed()) {
            throw passiveStreamFailure(
                "invalid-input",
                400,
                "Passive stream content must be a well-formed UTF-8 string.",
                { field: "content", stage: "input-validation" },
            );
        }

        const resolved = PassiveStreams.parseTarget(args.target, schemes, workspaceId);
        const explicitMimetype = args.mimetype !== undefined && args.mimetype.trim().length > 0
            ? args.mimetype.trim()
            : undefined;
        const initialMimetype = explicitMimetype
            ?? await PathMimetype.resolve(resolved.pathname, TEXT_PRIMITIVE_MIMETYPE, mimetypes);

        const upserted = await db.passive_stream_upsert_entry.get<{ id: number; default_channel: string }>({
            workspace_id: workspaceId,
            scheme: resolved.scheme,
            authority: resolved.authority,
            pathname: resolved.pathname,
            default_channel: resolved.fragment === null ? resolved.channel : "body",
        });
        if (upserted === undefined) throw new Error("passive_stream_upsert_entry returned no row.");
        const entryId = upserted.id;

        const ensured = await db.passive_stream_ensure_channel.get<{ name: string }>({
            entry_id: entryId,
            channel: resolved.channel,
            mimetype: initialMimetype,
        });
        const created = ensured !== undefined;

        const current = await db.channel_segment_state.get<{
            segmented: 0 | 1;
            first_line: number;
            lines: number;
            retained_bytes: number;
            weight: number;
            state: string;
            mimetype: string;
        }>({ entry_id: entryId, channel: resolved.channel });
        if (current === undefined) throw new Error("Passive stream channel missing after ensure.");

        if (current.state === "active") {
            throw passiveStreamFailure(
                "channel-active-stream",
                409,
                `Channel '${resolved.canonicalTarget}' has an active loop-bound stream subscription.`,
                { target: resolved.canonicalTarget },
            );
        }

        // Migrate static/closed channel to segmented `'passive'` state if needed.
        if (current.segmented === 0 || current.state !== "passive") {
            await db.set_channel_state.all({
                state: "passive",
                entry_id: entryId,
                channel: resolved.channel,
            });
        }
        if (explicitMimetype !== undefined) {
            await db.set_channel_mimetype.run({
                mimetype: explicitMimetype,
                entry_id: entryId,
                channel: resolved.channel,
            });
        }

        const mutation = mode === "replace"
            ? await ChannelSegments.replace(db, {
                entryId,
                channel: resolved.channel,
                content,
                weigh: contentWeight,
            })
            : await ChannelSegments.append(db, {
                entryId,
                channel: resolved.channel,
                chunk: content,
                weigh: contentWeight,
            });
        if (mutation === null || mutation === "unsegmented") {
            throw new Error("Passive stream channel failed segmented mutation.");
        }

        const runtimeSessionId = await RuntimeSession.ensure(db, workspaceId);
        const meta = await db.channel_meta.get<{
            workspace_id: number;
            scheme: string;
            authority: string;
            pathname: string;
            state: "passive" | "closed";
            mimetype: string;
            contentLength: number;
        }>({ entry_id: entryId, channel: resolved.channel });

        if (meta !== undefined && notify !== undefined) {
            notify(workspaceId, {
                entryId,
                sessionId: runtimeSessionId,
                target: renderAddress({ scheme: meta.scheme, authority: meta.authority, pathname: meta.pathname }),
                channel: resolved.channel,
                state: meta.state,
                contentLength: meta.contentLength,
                mimetype: meta.mimetype,
                passive: true,
            });
        }

        if (mode === "replace" || content.length > 0) {
            await PassiveStreams.#publishCoalescedAmbientDelta(db, {
                workspaceId,
                producerSessionId: runtimeSessionId,
                recipientSessionId: sessionId ?? null,
                entryId,
                resolved,
                defaultChannel: upserted.default_channel,
                firstLine: mutation.firstLine,
                beforeExtent: mutation.beforeExtent,
                afterExtent: mutation.afterExtent,
                retainedBytes: mutation.retainedBytes,
                mode,
            });
        }

        return Validator.assertPassiveStreamResult({
            entryId,
            target: resolved.canonicalTarget,
            channel: resolved.channel,
            mimetype: meta?.mimetype ?? explicitMimetype ?? current.mimetype,
            state: "passive",
            firstLine: mutation.firstLine,
            lines: mutation.afterExtent,
            retainedBytes: mutation.retainedBytes,
            created,
        });
    }

    static async close(args: {
        readonly db: Db;
        readonly schemes?: SchemeRegistry;
        readonly workspaceId: number;
        readonly target: string;
        readonly notify?: StreamEventNotify;
    }): Promise<PassiveStreamResult> {
        const { db, schemes, workspaceId, notify } = args;
        const resolved = PassiveStreams.parseTarget(args.target, schemes, workspaceId);
        const entry = await db.crud_find_workspace_entry.get<{ id: number; default_channel: string }>({
            workspace_id: workspaceId,
            scheme: resolved.scheme,
            authority: resolved.authority,
            pathname: resolved.pathname,
        });
        if (entry === undefined) {
            throw passiveStreamFailure(
                "entry-not-found",
                404,
                `No passive stream exists at ${resolved.canonicalTarget}.`,
                { target: resolved.canonicalTarget },
            );
        }
        const current = await db.channel_segment_state.get<{
            segmented: 0 | 1;
            first_line: number;
            lines: number;
            retained_bytes: number;
            weight: number;
            state: string;
            mimetype: string;
        }>({ entry_id: entry.id, channel: resolved.channel });
        if (current === undefined) {
            throw passiveStreamFailure(
                "channel-not-found",
                404,
                `Channel #${resolved.channel} does not exist at ${resolved.canonicalTarget}.`,
                { target: resolved.canonicalTarget, channel: resolved.channel },
            );
        }
        if (current.state === "active") {
            throw passiveStreamFailure(
                "channel-active-stream",
                409,
                `Channel '${resolved.canonicalTarget}' has an active loop-bound stream subscription.`,
                { target: resolved.canonicalTarget },
            );
        }
        if (current.state !== "closed") {
            await db.set_channel_state.all({
                state: "closed",
                entry_id: entry.id,
                channel: resolved.channel,
            });
            if (notify !== undefined) {
                const runtimeSessionId = await RuntimeSession.ensure(db, workspaceId);
                const meta = await db.channel_meta.get<{
                    workspace_id: number;
                    scheme: string;
                    authority: string;
                    pathname: string;
                    state: "closed";
                    mimetype: string;
                    contentLength: number;
                }>({ entry_id: entry.id, channel: resolved.channel });
                if (meta !== undefined) {
                    notify(workspaceId, {
                        entryId: entry.id,
                        sessionId: runtimeSessionId,
                        target: renderAddress({ scheme: meta.scheme, authority: meta.authority, pathname: meta.pathname }),
                        channel: resolved.channel,
                        state: "closed",
                        contentLength: meta.contentLength,
                        mimetype: meta.mimetype,
                        passive: true,
                    });
                }
            }
        }
        return Validator.assertPassiveStreamResult({
            entryId: entry.id,
            target: resolved.canonicalTarget,
            channel: resolved.channel,
            mimetype: current.mimetype,
            state: "closed",
            firstLine: current.first_line,
            lines: ChannelSegments.monotonicExtent(current.first_line, current.lines),
            retainedBytes: current.retained_bytes,
            created: false,
        });
    }

    static async #publishCoalescedAmbientDelta(
        db: Db,
        args: {
            readonly workspaceId: number;
            readonly producerSessionId: number;
            readonly recipientSessionId: number | null;
            readonly entryId: number;
            readonly resolved: ParsedPassiveTarget;
            readonly defaultChannel: string;
            readonly firstLine: number;
            readonly beforeExtent: number;
            readonly afterExtent: number;
            readonly retainedBytes: number;
            readonly mode: "append" | "replace";
        },
    ): Promise<void> {
        const {
            workspaceId,
            producerSessionId,
            recipientSessionId,
            entryId,
            resolved,
            defaultChannel,
            firstLine,
            beforeExtent,
            afterExtent,
            retainedBytes,
            mode,
        } = args;

        const visibleFragment = resolved.channel === defaultChannel ? null : resolved.channel;
        const workspaceBroadcast = recipientSessionId === null ? 1 : 0;

        const existing = await db.passive_stream_find_unobserved_ambient.get<{ id: number; rx: string }>({
            workspace_id: workspaceId,
            recipient_session_id: recipientSessionId,
            entry_id: entryId,
            fragment: visibleFragment,
            workspace_broadcast: workspaceBroadcast,
        });

        let effectiveBefore = beforeExtent;
        let effectiveMode = mode;
        if (existing !== undefined) {
            const parsedRx: unknown = JSON.parse(existing.rx);
            if (isRecord(parsedRx) && isRecord(parsedRx.receipt) && typeof parsedRx.receipt.before === "number") {
                effectiveBefore = parsedRx.receipt.before;
                if (
                    isRecord(parsedRx.receipt.effect)
                    && parsedRx.receipt.effect.requested === "1,-1"
                ) {
                    effectiveMode = "replace";
                }
            }
        }

        const receipt = buildPassiveReceipt({
            canonicalTarget: resolved.canonicalTarget,
            firstLine,
            before: effectiveBefore,
            after: afterExtent,
            retainedBytes,
            mode: effectiveMode,
        });
        const rx = JSON.stringify({ status: 200, receipt });

        if (existing !== undefined) {
            await db.passive_stream_update_ambient.run({ id: existing.id, rx });
            return;
        }

        await db.passive_stream_insert_ambient.run({
            workspace_id: workspaceId,
            producer_session_id: producerSessionId,
            recipient_session_id: recipientSessionId,
            workspace_broadcast: workspaceBroadcast,
            entry_id: entryId,
            source: resolved.scheme,
            scheme: resolved.scheme,
            hostname: resolved.parsed.hostname,
            pathname: resolved.parsed.pathname,
            fragment: visibleFragment,
            rx,
        });
    }
}
