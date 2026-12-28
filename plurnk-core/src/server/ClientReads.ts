// {§workspace-entries} The client read surface: one entry with its channels, workspace entry byte downloads, and the log projection. Split out of Daemon, which keeps the delegating entry points.
import { Readable } from "node:stream";
import type { Db } from "../sql/Db.ts";
import { Knob } from "@plurnk/plurnk-meta";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import type Engine from "../loop/Engine.ts";
import { PlurnkParser, parsePath } from "@plurnk/plurnk-parser";
import { isRecord, Validator, type ApplicationStream, type ApplicationStreamChannel, type ClientEntryChannel, type ClientEntryFindItem, type ClientEntryFindResult, type EntryReadResult, type FindStatement, type LogEntryWire } from "@plurnk/plurnk-contracts";
import type { WorkspaceEntryDownload } from "@plurnk/plurnk-contracts/port";
import MimetypeBinary from "../content/mimetype-binary.ts";
import { refineTextEntryDownloadMimetype, resolveDownloadMimetype } from "./download-mimetype.ts";
import { entryChannelWireBytes } from "../schemes/_entry-crud.ts";
import Plurnk from "../schemes/Plurnk.ts";
import { contentHash } from "../sql/content-hash.ts";
import LogEntry, { type LogEntryRow } from "./logEntry.ts";
import ClientInput from "./client-input.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import RuntimeSession from "../session/RuntimeSession.ts";
import type WorkspaceGate from "../session/WorkspaceGate.ts";
import type WorkspaceResidency from "./WorkspaceResidency.ts";
import { daemonFailure } from "./daemon-results.ts";
import { renderAddress } from "../sql/plurnk-uri.ts";
import type { ChannelRow } from "./Daemon.ts";
import type { ComputedClientChannel } from "../loop/Dispatcher.ts";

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
    readonly #mimetypes: Mimetypes | undefined;
    readonly #hasSkillTreeSource: () => boolean;
    readonly #readSkillFileBytes: ((args: {
        readonly workspaceId: number;
        readonly alias: string;
        readonly path: string;
    }) => Promise<Uint8Array | null>) | undefined;

    constructor({
        db,
        engine,
        workspaceGate,
        residency,
        mimetypes,
        hasSkillTreeSource,
        readSkillFileBytes,
    }: {
        db: Db;
        engine: Engine;
        workspaceGate: WorkspaceGate;
        residency: WorkspaceResidency;
        mimetypes?: Mimetypes;
        hasSkillTreeSource?: () => boolean;
        readSkillFileBytes?: (args: {
            readonly workspaceId: number;
            readonly alias: string;
            readonly path: string;
        }) => Promise<Uint8Array | null>;
    }) {
        this.#db = db;
        this.#engine = engine;
        this.#workspaceGate = workspaceGate;
        this.#residency = residency;
        this.#mimetypes = mimetypes;
        this.#hasSkillTreeSource = hasSkillTreeSource ?? (() => false);
        this.#readSkillFileBytes = readSkillFileBytes;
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

    // {§methods} Stream a binary or UTF-8 virtual entry channel with SHA-256 `revision` without requiring a `sessionId`
    // for workspace-scoped schemes (`workspace:///`, `skill://`, `persona://`, `acp://`, `plurnk:///messages/*`, `message://`).
    async openWorkspaceEntryDownload(args: {
        readonly workspaceId: number;
        readonly sessionId?: number;
        readonly target: string;
        readonly channel?: string;
    }): Promise<WorkspaceEntryDownload> {
        const workspaceId = ClientInput.assertId("entry.download", "workspaceId", args.workspaceId);
        if (await this.#db.envelope_get_workspace.get({ id: workspaceId }) === undefined) {
            throw daemonFailure(
                "daemon:workspace",
                "workspace-not-found",
                404,
                `Workspace ${workspaceId} does not exist.`,
                { workspaceId },
            );
        }
        const explicitSessionId = args.sessionId === undefined
            ? undefined
            : await this.#ownedSession("entry.download", { workspaceId, sessionId: args.sessionId });
        if (typeof args.target !== "string" || args.target.trim().length === 0) {
            throw daemonFailure(
                "daemon:input",
                "target-invalid",
                400,
                "target must be a non-empty virtual entry URI.",
                {
                    context: "entry.download",
                    field: "target",
                    stage: "input-validation",
                    recovery: "Provide an entry URI.",
                    retryable: false,
                },
            );
        }
        const channel = ClientInput.assertOptionalChannel("entry.download", args.channel);
        let parsed;
        try {
            parsed = parsePath(args.target);
        } catch {
            parsed = null;
        }
        if (parsed === null || parsed.kind !== "url" || parsed.scheme === "file") {
            throw daemonFailure(
                "daemon:entry",
                "target-invalid",
                400,
                `The entry target '${args.target}' is not a virtual entry URI.`,
                {
                    target: args.target,
                    stage: "entry-download",
                    recovery: "Use a virtual scheme://path target, or /files for project files.",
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
                {
                    stage: "entry-download",
                    recovery: "Remove credentials from the entry URL.",
                    retryable: false,
                },
            );
        }
        if ((parsed.scheme === "session" || parsed.scheme === "log") && explicitSessionId === undefined) {
            throw daemonFailure(
                "daemon:entry",
                "session-required",
                400,
                `Scheme '${parsed.scheme}:' requires a sessionId.`,
                {
                    target: args.target,
                    scheme: parsed.scheme,
                    stage: "entry-download",
                    retryable: false,
                },
            );
        }

        // Binary skill asset parity: stream raw bytes from skill://<alias>/<subpath> without UTF-8 text loss.
        const skillAlias = parsed.scheme === "skill" ? (parsed.hostname ?? "") : "";
        const skillSubpath = parsed.scheme === "skill" ? (parsed.pathname ?? "").replace(/^\/+/u, "") : "";
        const requestedChannel = channel ?? parsed.fragment ?? this.#engine.defaultChannelAt(parsed, workspaceId);
        if (
            parsed.scheme === "skill" &&
            skillAlias.length > 0 &&
            skillSubpath.length > 0 &&
            (requestedChannel === undefined || requestedChannel === "body") &&
            this.#hasSkillTreeSource() &&
            this.#readSkillFileBytes !== undefined
        ) {
            const rawBytes = await this.#readSkillFileBytes({
                workspaceId,
                alias: skillAlias,
                path: skillSubpath,
            });
            if (rawBytes === null) {
                throw daemonFailure(
                    "daemon:entry",
                    "entry-not-found",
                    404,
                    `No visible entry exists at skill://${skillAlias}/${skillSubpath}.`,
                    { target: `skill://${skillAlias}/${skillSubpath}` },
                );
            }
            const bytes = Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
            const { mimetype: rawMimetype, binary } = await resolveDownloadMimetype({
                path: skillSubpath,
                source: bytes,
                mimetypes: this.#mimetypes,
                fallback: "application/octet-stream",
            });
            return {
                target: `skill://${skillAlias}/${skillSubpath}`,
                channel: "body",
                mimetype: rawMimetype,
                binary,
                sizeBytes: bytes.byteLength,
                revision: contentHash(bytes),
                openStream: () => Readable.from([bytes]),
            };
        }

        // Direct raw byte streaming for plurnk:///messages/<session>/<loopId>/<replyId>/<index>/<+name>.
        if (
            parsed.scheme === "plurnk" &&
            (parsed.hostname === null || parsed.hostname === "") &&
            (parsed.pathname ?? "").startsWith("/messages/") &&
            (requestedChannel === undefined || requestedChannel === "body")
        ) {
            const found = await Plurnk.readMessageAttachmentBytes(this.#db, workspaceId, parsed.pathname);
            if (found === null) {
                throw daemonFailure(
                    "daemon:entry",
                    "entry-not-found",
                    404,
                    `No visible entry exists at plurnk://${parsed.pathname}.`,
                    { target: `plurnk://${parsed.pathname}` },
                );
            }
            const binary = await MimetypeBinary.isBinaryMimetype(found.mediaType, this.#mimetypes);
            const bytes = Buffer.from(found.bytes.buffer, found.bytes.byteOffset, found.bytes.byteLength);
            return {
                target: `plurnk://${parsed.pathname}`,
                channel: "body",
                mimetype: found.mediaType,
                binary,
                sizeBytes: bytes.byteLength,
                revision: contentHash(bytes),
                openStream: () => Readable.from([bytes]),
            };
        }

        const readResult = channel !== undefined
            ? await this.readEntry({
                  workspaceId,
                  ...(explicitSessionId === undefined ? {} : { sessionId: explicitSessionId }),
                  target: args.target,
                  channel,
              })
            : await this.readEntryChannel({
                  workspaceId,
                  ...(explicitSessionId === undefined ? {} : { sessionId: explicitSessionId }),
                  target: args.target,
              });
        if (readResult.entry === null) {
            throw new OperationFailureError(Results.assert(readResult));
        }
        const channelEntries = Object.entries(readResult.entry.channels);
        const selectedPair = channel !== undefined
            ? (Object.hasOwn(readResult.entry.channels, channel) && readResult.entry.channels[channel] !== undefined
                  ? ([channel, readResult.entry.channels[channel]] as const)
                  : undefined)
            : channelEntries[0];
        if (selectedPair === undefined) {
            throw daemonFailure(
                "daemon:entry",
                "channel-not-found",
                404,
                channel !== undefined
                    ? `Channel #${channel} does not exist at ${readResult.entry.target}.`
                    : `No readable channel exists at ${readResult.entry.target}.`,
                {
                    target: readResult.entry.target,
                    ...(channel === undefined ? {} : { requestedChannel: channel }),
                    availableChannels: channelEntries.map(([name]) => name).filter((name) => name.length > 0),
                    retryable: false,
                },
            );
        }
        const [selectedChannelName, selectedChannel] = selectedPair;
        const storedMimetype = selectedChannel.mimetype || "text/plain";
        const bytes = await entryChannelWireBytes(selectedChannel.content, storedMimetype, this.#mimetypes);
        const rawMimetype = selectedChannelName === "body"
            ? await refineTextEntryDownloadMimetype({
                  path: parsed.pathname,
                  storedMimetype,
                  bytes,
                  mimetypes: this.#mimetypes,
              })
            : storedMimetype;
        const binary = await MimetypeBinary.isBinaryMimetype(rawMimetype, this.#mimetypes);
        return {
            target: readResult.entry.target,
            channel: selectedChannelName,
            mimetype: rawMimetype,
            binary,
            sizeBytes: bytes.byteLength,
            revision: contentHash(bytes),
            openStream: () => Readable.from([bytes]),
        };
    }

    // {§methods} Virtual scheme discovery (`session://`, `workspace:///`, `plurnk:///`, `skill://`, `mcp:///`, `log:///`, `exec:///`, `ops://`).
    async findEntries(args: {
        workspaceId: number;
        sessionId?: number;
        path: string;
        pattern?: string;
        limit?: number;
    }): Promise<ClientEntryFindResult> {
        const workspaceId = ClientInput.assertId("entry.find", "workspaceId", args.workspaceId);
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
            sessionId = ClientInput.assertId("entry.find", "sessionId", args.sessionId);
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
                        retryable: false,
                    },
                );
            }
        }
        if (typeof args.path !== "string" || args.path.trim().length === 0) {
            throw daemonFailure(
                "daemon:input",
                "path-invalid",
                400,
                "path must be a non-empty virtual entry URI or glob.",
                {
                    context: "entry.find",
                    field: "path",
                    stage: "input-validation",
                    recovery: "Provide a virtual entry URI or glob such as session://<name>/** or workspace:///**.",
                    retryable: false,
                },
            );
        }
        if (args.pattern !== undefined && typeof args.pattern !== "string") {
            throw daemonFailure(
                "daemon:input",
                "pattern-invalid",
                400,
                "pattern must be a string.",
                { context: "entry.find", field: "pattern", stage: "input-validation", retryable: false },
            );
        }
        let effectiveLimit = 200;
        if (args.limit !== undefined) {
            if (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 1000) {
                throw daemonFailure(
                    "daemon:input",
                    "limit-invalid",
                    400,
                    "limit must be an integer between 1 and 1000.",
                    { context: "entry.find", field: "limit", stage: "input-validation", retryable: false },
                );
            }
            effectiveLimit = args.limit;
        }
        let parsed;
        try {
            parsed = parsePath(args.path);
        } catch {
            parsed = null;
        }
        if (parsed === null || parsed.kind !== "url" || parsed.scheme === "file") {
            throw daemonFailure(
                "daemon:entry",
                "scheme-not-supported",
                400,
                `Target '${args.path}' is not a virtual entry URI.`,
                {
                    path: args.path,
                    stage: "entry-find",
                    recovery: "Use workspace.files.list for project files, or a virtual scheme URI such as session://<name>/** or workspace:///**.",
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
                { stage: "entry-find", recovery: "Remove credentials from the entry URL.", retryable: false },
            );
        }
        const requiresResidency = parsed.scheme !== "session";
        const releaseCapabilities = requiresResidency
            ? await this.#residency.acquire(workspaceId)
            : () => {};
        let releaseWorkspace: (() => void) | undefined;
        try {
            releaseWorkspace = await this.#workspaceGate.acquireTurn(workspaceId, sessionId);
            if (requiresResidency) {
                await this.#residency.reconcile(workspaceId);
            }
            const lowered = PlurnkParser.lowerToolCall("plurnk", "find", {
                path: args.path,
                range: `1,${effectiveLimit}`,
                ...(args.pattern !== undefined && args.pattern.length > 0 ? { pattern: args.pattern } : {}),
            });
            const loweredError = lowered.items.find(
                (i): i is Extract<typeof i, { kind: "error" }> => i.kind === "error" && i.error.severity === "error",
            );
            const loweredStmt = lowered.items.find(
                (i): i is Extract<typeof i, { kind: "statement" }> =>
                    i.kind === "statement" && i.statement.op === "find",
            );
            if (loweredError !== undefined || loweredStmt === undefined || loweredStmt.statement.op !== "find") {
                throw daemonFailure(
                    "daemon:input",
                    "pattern-invalid",
                    400,
                    loweredError?.error.message ?? "Invalid entry.find query.",
                    { context: "entry.find", stage: "input-validation", retryable: false },
                );
            }
            const statement: FindStatement = loweredStmt.statement;
            const found = await this.#engine.findClientEntries({ statement, workspaceId, sessionId });
            if (found.status >= 400) {
                throw new OperationFailureError(Results.assert(found));
            }
            if (found.status === 204) {
                return Validator.assertClientEntryFindResult({ total: 0, truncated: false, items: [] });
            }
            const rawResults: unknown[] = Array.isArray(found.results) ? found.results : [];
            const items: ClientEntryFindItem[] = [];
            let locationMode = false;
            for (const rawItem of rawResults) {
                if (Array.isArray(rawItem)) {
                    const head: unknown = rawItem[0];
                    if (!isRecord(head) || typeof head.path !== "string") continue;
                    const headPath = head.path;
                    if ("items" in head) {
                        items.push({
                            uri: headPath,
                            mimetype: null,
                            weight: typeof head.weight === "number" ? head.weight : 0,
                            channels: [],
                        });
                        continue;
                    }
                    const rest = rawItem.slice(1).filter(isRecord);
                    const channels = rest
                        .map((ch) => (typeof ch.path === "string" ? ch.path : ""))
                        .filter((p) => p.length > 0)
                        .map((p) => {
                            const idx = p.indexOf("#");
                            return idx >= 0 ? p.slice(idx + 1) : p;
                        });
                    const weight = [head, ...rest].reduce(
                        (sum, ch) => sum + (typeof ch.weight === "number" ? ch.weight : 0),
                        0,
                    );
                    items.push({
                        uri: headPath,
                        mimetype: typeof head.mimetype === "string" ? head.mimetype : null,
                        weight,
                        ...(typeof head.lines === "number" ? { lines: head.lines } : {}),
                        ...(typeof head.aside === "string" ? { aside: head.aside } : {}),
                        ...(typeof head.matchLocationCount === "number" ? { matchCount: head.matchLocationCount } : {}),
                        channels,
                    });
                } else if (isRecord(rawItem)) {
                    locationMode = true;
                }
            }
            if (locationMode && items.length === 0) {
                const authority = parsed.hostname ?? "";
                const pathname = parsed.pathname === "/" ? "" : (parsed.pathname ?? "");
                const canonicalUri = renderAddress({ scheme: parsed.scheme, authority, pathname });
                const entryRow = await this.#db.entry_read_lookup.get<{ id: number }>({
                    workspace_id: workspaceId,
                    scheme: parsed.scheme,
                    authority,
                    pathname,
                });
                const channelRows = entryRow === undefined
                    ? []
                    : await this.#db.entry_read_channels.all<ChannelRow>({ entry_id: entryRow.id });
                const defaultCh = this.#engine.defaultChannelAt(parsed, workspaceId) ?? "body";
                const primary = channelRows.find((r) => r.name === defaultCh) ?? channelRows[0];
                const siblingNames = channelRows
                    .map((r) => r.name)
                    .filter((name) => name.length > 0 && name !== (primary?.name ?? defaultCh));
                const weight = channelRows.reduce((sum, r) => sum + r.weight, 0);
                const matchCount = typeof found.matchLocationCount === "number"
                    ? found.matchLocationCount
                    : rawResults.length;
                items.push({
                    uri: canonicalUri,
                    mimetype: primary?.mimetype ?? null,
                    weight,
                    ...(primary !== undefined
                        ? { lines: primary.content.length === 0 ? 0 : primary.content.split(/\r\n|\r|\n/u).length }
                        : {}),
                    matchCount,
                    channels: siblingNames,
                });
            }
            const range = isRecord(found.range) ? found.range : null;
            const total = locationMode
                ? items.length
                : typeof range?.total === "number"
                    ? range.total
                    : items.length;
            const returnedEnd = Array.isArray(range?.returned) && typeof range.returned[1] === "number"
                ? range.returned[1]
                : items.length;
            const truncated = !locationMode && returnedEnd < total;
            return Validator.assertClientEntryFindResult({ total, truncated, items });
        } finally {
            releaseWorkspace?.();
            releaseCapabilities();
        }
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
