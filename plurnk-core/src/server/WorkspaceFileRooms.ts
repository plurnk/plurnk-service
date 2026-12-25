// {§workspace-files} Ephemeral UTF-8 Yjs collaborative file rooms, awareness attribution,
// disk-diff projection, mandatory pre-operation flush barrier, and idle room eviction.

import {
    Problems,
    isRecord,
    type ProblemDetails,
    type WorkspaceFileChangedNotification,
    type WorkspaceFileRevision,
} from "@plurnk/plurnk-contracts";
import type {
    WorkspaceFileLivePeer,
    WorkspaceFileLiveSession,
} from "@plurnk/plurnk-contracts/port";
import { diffLines } from "diff";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import Results, { OperationFailureError } from "../sql/results.ts";
import WorkspaceFiles from "./WorkspaceFiles.ts";

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

const SYNC_STEP_1 = 0;
const SYNC_STEP_2 = 1;
const SYNC_UPDATE = 2;

const WS_CLOSE_STOPPING = 1001;
const WS_CLOSE_IDLE = 4000;
const WS_CLOSE_REMOVED = 4004;

export interface WorkspaceFileRoomsDeps {
    readonly workspaceFiles: WorkspaceFiles;
    readonly noteActivity?: () => void;
    readonly notifyFileChanged?: (payload: WorkspaceFileChangedNotification) => void;
}

interface RoomPeer {
    readonly peer: WorkspaceFileLivePeer;
    readonly actor: string | null;
    readonly authenticated: boolean;
    readonly ownedClientIds: Set<number>;
    closed: boolean;
}

export type WorkspaceFileEol = "\n" | "\r\n" | "";

/**
 * {§workspace-files} Frame room text on logical lines (`TextCoordinates.logicalLines` / POSIX `endofline`),
 * stripping one terminating EOL (`\r\n` or `\n`) in `Y.Text("content")` while preserving explicit `noeol` (`""`).
 */
export const splitTrailingEol = (
    rawContent: string,
): { readonly logicalText: string; readonly eol: WorkspaceFileEol } => {
    if (rawContent.length === 0) {
        return { logicalText: "", eol: "\n" };
    }
    if (rawContent.endsWith("\r\n")) {
        return { logicalText: rawContent.slice(0, -2), eol: "\r\n" };
    }
    if (rawContent.endsWith("\n")) {
        return { logicalText: rawContent.slice(0, -1), eol: "\n" };
    }
    return { logicalText: rawContent, eol: "" };
};

export const joinTrailingEol = (logicalText: string, eol: WorkspaceFileEol): string =>
    logicalText.length === 0 ? "" : `${logicalText}${eol}`;

interface LiveRoom {
    readonly key: string;
    readonly workspaceId: number;
    path: string;
    readonly epoch: string;
    mimetype: string;
    readonly doc: Y.Doc;
    readonly ytext: Y.Text;
    readonly awareness: awarenessProtocol.Awareness;
    readonly peers: Set<RoomPeer>;
    eol: WorkspaceFileEol;
    lastFlushedLogicalText: string;
    lastFlushedDiskText: string;
    lastFlushedRevision: WorkspaceFileRevision;
    currentUtf8Bytes: number;
    dirty: boolean;
    dirtyActor: string | undefined;
    flushTimer: ReturnType<typeof setTimeout> | null;
    flushPromise: Promise<void> | null;
    flushQueued: boolean;
    selfWriteDepth: number;
    idleTimer: ReturnType<typeof setTimeout> | null;
    watcher: FSWatcher | null;
    syncChain: Promise<boolean>;
    externalSyncInFlight: boolean;
    externalSyncQueued: boolean;
    evicted: boolean;
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

const sharedAffixes = (a: string, b: string): { readonly prefix: number; readonly suffix: number } => {
    const minLen = Math.min(a.length, b.length);
    let prefix = 0;
    while (prefix < minLen && a.charCodeAt(prefix) === b.charCodeAt(prefix)) {
        prefix += 1;
    }
    if (prefix > 0 && prefix < minLen && isHighSurrogate(a.charCodeAt(prefix - 1))) {
        prefix -= 1;
    }
    let suffix = 0;
    const maxSuffix = minLen - prefix;
    while (
        suffix < maxSuffix
        && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)
    ) {
        suffix += 1;
    }
    if (suffix > 0 && isLowSurrogate(a.charCodeAt(a.length - suffix))) {
        suffix -= 1;
    }
    return { prefix, suffix };
};

/**
 * {§workspace-files} Apply minimal character-refined diffs from `ytext.toString()` to `nextText`
 * so connected collaborators retain their relative Yjs cursor anchors around external or model edits.
 */
export const applyMinimalYTextDiff = (ytext: Y.Text, nextText: string): void => {
    const prevText = ytext.toJSON();
    if (prevText === nextText) return;
    const outer = sharedAffixes(prevText, nextText);
    const prevMid = prevText.slice(outer.prefix, prevText.length - outer.suffix);
    const nextMid = nextText.slice(outer.prefix, nextText.length - outer.suffix);
    const parts = diffLines(prevMid, nextMid);

    let cursor = outer.prefix;
    let index = 0;
    while (index < parts.length) {
        const part = parts[index];
        if (!part.added && !part.removed) {
            cursor += part.value.length;
            index += 1;
            continue;
        }
        let removedText = "";
        let addedText = "";
        while (index < parts.length && (parts[index].added || parts[index].removed)) {
            if (parts[index].removed) removedText += parts[index].value;
            if (parts[index].added) addedText += parts[index].value;
            index += 1;
        }
        const local = sharedAffixes(removedText, addedText);
        const delLen = removedText.length - local.prefix - local.suffix;
        const insText = addedText.slice(local.prefix, addedText.length - local.suffix);
        if (delLen > 0) {
            ytext.delete(cursor + local.prefix, delLen);
        }
        if (insText.length > 0) {
            ytext.insert(cursor + local.prefix, insText);
        }
        cursor += addedText.length;
    }
};

interface LineEditHunk {
    readonly start: number;
    readonly end: number;
    readonly lines: readonly string[];
}

const splitLogicalLines = (text: string): string[] => {
    if (text.length === 0) return [];
    const out: string[] = [];
    let start = 0;
    for (let i = 0; i < text.length; i += 1) {
        if (text.charCodeAt(i) === 10) {
            out.push(text.slice(start, i + 1));
            start = i + 1;
        }
    }
    if (start < text.length) out.push(text.slice(start));
    return out;
};

const computeLineHunks = (baseText: string, modifiedText: string): readonly LineEditHunk[] => {
    const parts = diffLines(baseText, modifiedText);
    const hunks: LineEditHunk[] = [];
    let baseLine = 0;
    let i = 0;
    while (i < parts.length) {
        const p = parts[i];
        if (!p.added && !p.removed) {
            baseLine += splitLogicalLines(p.value).length;
            i += 1;
            continue;
        }
        let removedCount = 0;
        const addedLines: string[] = [];
        while (i < parts.length && (parts[i].added || parts[i].removed)) {
            if (parts[i].removed) removedCount += splitLogicalLines(parts[i].value).length;
            if (parts[i].added) addedLines.push(...splitLogicalLines(parts[i].value));
            i += 1;
        }
        hunks.push({
            start: baseLine,
            end: baseLine + removedCount,
            lines: addedLines,
        });
        baseLine += removedCount;
    }
    return hunks;
};

/**
 * {§workspace-files} Merge rare out-of-band OS disk writes with un-flushed in-memory room keystrokes,
 * preserving non-overlapping hunks from both sides and preferring live room keystrokes on same-line collisions.
 */
export const mergeConcurrentRoomAndDisk = (baseText: string, roomText: string, diskText: string): string => {
    if (roomText === baseText) return diskText;
    if (diskText === baseText || roomText === diskText) return roomText;

    const baseLines = splitLogicalLines(baseText);
    const roomHunks = computeLineHunks(baseText, roomText);
    const diskHunks = computeLineHunks(baseText, diskText);

    const hunksOverlap = (a: LineEditHunk, b: LineEditHunk): boolean => {
        if (a.start === a.end && b.start === b.end) return a.start === b.start;
        if (a.start === a.end) return a.start >= b.start && a.start <= b.end;
        if (b.start === b.end) return b.start >= a.start && b.start <= a.end;
        return a.start < b.end && b.start < a.end;
    };

    const acceptedDiskHunks = diskHunks.filter(
        (dHunk) => !roomHunks.some((rHunk) => hunksOverlap(rHunk, dHunk)),
    );
    const combined = [
        ...roomHunks.map((h) => ({ ...h, priority: 0 })),
        ...acceptedDiskHunks.map((h) => ({ ...h, priority: 1 })),
    ].toSorted((a, b) => a.start - b.start || a.end - b.end || a.priority - b.priority);

    const out: string[] = [];
    let cursor = 0;
    for (const hunk of combined) {
        if (hunk.start > cursor) {
            out.push(...baseLines.slice(cursor, hunk.start));
        }
        out.push(...hunk.lines);
        cursor = Math.max(cursor, hunk.end);
    }
    if (cursor < baseLines.length) {
        out.push(...baseLines.slice(cursor));
    }
    return out.join("");
};

const revisionsMatch = (a: WorkspaceFileRevision, b: WorkspaceFileRevision): boolean =>
    a.fingerprint === b.fingerprint && (a.hash === null || b.hash === null || a.hash === b.hash);

const encodeSyncUpdate = (update: Uint8Array): Uint8Array => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MSG_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    return encoding.toUint8Array(encoder);
};

const encodeAwarenessFrame = (awareness: awarenessProtocol.Awareness, clientIds: number[]): Uint8Array => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MSG_AWARENESS);
    encoding.writeVarUint8Array(
        encoder,
        awarenessProtocol.encodeAwarenessUpdate(awareness, clientIds),
    );
    return encoding.toUint8Array(encoder);
};

const roomProblem = (
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
): ProblemDetails => Problems.create("workspace:files", code, status, detail, {
    code: `workspace:files/${code}`,
    retryable: false,
    ...extensions,
});

const roomFailure = (
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
): OperationFailureError => new OperationFailureError(
    Results.failure("workspace:files", code, status, detail, {}, { retryable: false, ...extensions }),
);

export default class WorkspaceFileRooms {
    readonly #workspaceFiles: WorkspaceFiles;
    readonly #noteActivity: (() => void) | undefined;
    readonly #notifyFileChanged: ((payload: WorkspaceFileChangedNotification) => void) | undefined;
    readonly #rooms = new Map<string, LiveRoom>();
    readonly #roomsByWorkspace = new Map<number, Set<LiveRoom>>();
    readonly #pendingOpens = new Map<string, Promise<LiveRoom>>();
    readonly #workspaceMutationDepth = new Map<number, number>();
    #closing = false;

    constructor(deps: WorkspaceFileRoomsDeps) {
        this.#workspaceFiles = deps.workspaceFiles;
        this.#noteActivity = deps.noteActivity;
        this.#notifyFileChanged = deps.notifyFileChanged;
    }

    hasPendingFlushes(): boolean {
        for (const room of this.#rooms.values()) {
            if (room.flushTimer !== null || room.flushPromise !== null) {
                return true;
            }
        }
        return false;
    }

    activeRoomCount(workspaceId?: number): number {
        if (workspaceId === undefined) return this.#rooms.size;
        return this.#roomsByWorkspace.get(workspaceId)?.size ?? 0;
    }

    #flushDirtyWorkspace(workspaceId: number): Promise<void> | null {
        const wsRooms = this.#roomsByWorkspace.get(workspaceId);
        if (wsRooms === undefined || wsRooms.size === 0) return null;
        const targets = [...wsRooms].filter(
            (room) => !room.evicted && (room.dirty || room.flushTimer !== null || room.flushPromise !== null),
        );
        if (targets.length === 0) return null;
        return Promise.all(targets.map((room) => this.#flushRoomNow(room))).then(() => undefined);
    }

    #enterWorkspaceMutation(workspaceId: number): () => void {
        const prev = this.#workspaceMutationDepth.get(workspaceId) ?? 0;
        this.#workspaceMutationDepth.set(workspaceId, prev + 1);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            setImmediate(() => {
                const cur = this.#workspaceMutationDepth.get(workspaceId) ?? 0;
                if (cur <= 1) {
                    this.#workspaceMutationDepth.delete(workspaceId);
                } else {
                    this.#workspaceMutationDepth.set(workspaceId, cur - 1);
                }
            });
        };
    }

    /**
     * {§workspace-files} Mandatory pre-operation flush barrier: ensures any un-flushed in-memory
     * collaborative edits in `workspaceId` hit disk before model statements or HTTP file operations run.
     */
    flushWorkspace(workspaceId: number): Promise<void> {
        return this.#flushDirtyWorkspace(workspaceId) ?? Promise.resolve();
    }

    withWorkspaceFlush<T>(workspaceId: number, run: () => Promise<T>): Promise<T> {
        const flush = this.#flushDirtyWorkspace(workspaceId);
        if (flush === null) return run();
        return flush.then(run);
    }

    /**
     * {§workspace-files} Flush dirty rooms for `workspaceId` and suppress raw `fs.watch` external attribution
     * until the in-process daemon operation settles and emits its authoritative `workspace/file-changed` event.
     */
    beginWorkspaceOperation(workspaceId: number): Promise<() => void> {
        const flush = this.#flushDirtyWorkspace(workspaceId);
        if (flush === null) return Promise.resolve(this.#enterWorkspaceMutation(workspaceId));
        return flush.then(() => this.#enterWorkspaceMutation(workspaceId));
    }

    withWorkspaceOperation<T>(workspaceId: number, run: () => Promise<T>): Promise<T> {
        const flush = this.#flushDirtyWorkspace(workspaceId);
        if (flush === null) {
            const release = this.#enterWorkspaceMutation(workspaceId);
            return run().finally(release);
        }
        return flush.then(() => {
            const release = this.#enterWorkspaceMutation(workspaceId);
            return run().finally(release);
        });
    }

    /**
     * {§workspace-files} Post-executor sync: projects any disk mutations performed by `sh`/`js`/`python3`
     * into active rooms for `workspaceId`.
     */
    async syncWorkspaceFromDisk(
        workspaceId: number,
        source: "model" | "client" | "external" = "model",
    ): Promise<void> {
        const wsRooms = this.#roomsByWorkspace.get(workspaceId);
        if (wsRooms === undefined || wsRooms.size === 0) return;
        await Promise.all(
            [...wsRooms]
                .filter((room) => !room.evicted)
                .map((room) => this.#enqueueRoomDiskSync(room, source)),
        );
    }

    onFileChanged(payload: WorkspaceFileChangedNotification): void {
        const wsRooms = this.#roomsByWorkspace.get(payload.workspaceId);
        if (wsRooms === undefined || wsRooms.size === 0) return;

        if (payload.event === "move" && payload.paths.length >= 2) {
            const [fromPath, toPath] = payload.paths;
            const room = this.#rooms.get(this.#roomKey(payload.workspaceId, fromPath));
            if (room !== undefined && !room.evicted) {
                this.#broadcastJson(room, {
                    type: "external-change",
                    event: "move",
                    source: payload.source,
                    nextPath: toPath,
                    ...(payload.actor !== undefined ? { actor: payload.actor } : {}),
                });
                void this.#evictRoom(room, WS_CLOSE_REMOVED, "file-moved", false);
            }
            return;
        }

        for (const changedPath of payload.paths) {
            const room = this.#rooms.get(this.#roomKey(payload.workspaceId, changedPath));
            if (room === undefined || room.evicted) continue;
            if (payload.event === "delete") {
                this.#broadcastJson(room, {
                    type: "external-change",
                    event: "delete",
                    source: payload.source,
                    ...(payload.actor !== undefined ? { actor: payload.actor } : {}),
                });
                void this.#evictRoom(room, WS_CLOSE_REMOVED, "file-deleted", false);
                continue;
            }
            if (payload.event === "write") {
                if (room.selfWriteDepth > 0 && payload.source === "client") {
                    continue;
                }
                void this.#enqueueRoomDiskSync(room, payload.source, payload.actor);
            }
        }
    }

    async reconcileWorkspaceMembership(workspaceId: number): Promise<void> {
        const wsRooms = this.#roomsByWorkspace.get(workspaceId);
        if (wsRooms === undefined || wsRooms.size === 0) return;
        await Promise.allSettled(
            [...wsRooms].map(async (room) => {
                if (room.evicted) return;
                const writableMember = await this.#workspaceFiles.isWritableMember(workspaceId, room.path);
                if (!writableMember && !room.evicted) {
                    this.#broadcastJson(room, {
                        type: "external-change",
                        event: "delete",
                        source: "client",
                    });
                    await this.#evictRoom(room, WS_CLOSE_REMOVED, "file-removed", false);
                }
            }),
        );
    }

    async openSession(args: {
        readonly workspaceId: number;
        readonly path: string;
        readonly actor?: string;
        readonly authenticated?: boolean;
        readonly isFullWorkspaceAuthority?: boolean;
        readonly peer: WorkspaceFileLivePeer;
    }): Promise<WorkspaceFileLiveSession> {
        if (this.#closing) {
            throw roomFailure("service-stopping", 503, "Service is stopping.", { retryable: true });
        }

        await this.#workspaceFiles.assertControlPlaneWriteAdmitted(
            args.workspaceId,
            args.path,
            args.isFullWorkspaceAuthority,
        );
        const room = await this.#acquireRoom(args.workspaceId, args.path);
        const actor = typeof args.actor === "string" && args.actor.trim().length > 0
            ? args.actor.trim()
            : null;
        const roomPeer: RoomPeer = {
            peer: args.peer,
            actor,
            authenticated: args.authenticated === true,
            ownedClientIds: new Set<number>(),
            closed: false,
        };
        room.peers.add(roomPeer);
        this.#armIdleTimer(room);

        this.#sendJson(roomPeer, {
            type: "ready",
            epoch: room.epoch,
            path: room.path,
            mimetype: room.mimetype,
            revision: room.lastFlushedRevision,
            actor,
        });

        const step1Encoder = encoding.createEncoder();
        encoding.writeVarUint(step1Encoder, MSG_SYNC);
        syncProtocol.writeSyncStep1(step1Encoder, room.doc);
        this.#sendBinary(roomPeer, encoding.toUint8Array(step1Encoder));

        const step2Encoder = encoding.createEncoder();
        encoding.writeVarUint(step2Encoder, MSG_SYNC);
        syncProtocol.writeSyncStep2(step2Encoder, room.doc);
        this.#sendBinary(roomPeer, encoding.toUint8Array(step2Encoder));

        const activeAwarenessIds = [...room.awareness.getStates().keys()];
        if (activeAwarenessIds.length > 0) {
            this.#sendBinary(roomPeer, encodeAwarenessFrame(room.awareness, activeAwarenessIds));
        }

        return {
            epoch: room.epoch,
            path: room.path,
            mimetype: room.mimetype,
            revision: room.lastFlushedRevision,
            actor,
            receiveBinary: (frame: Uint8Array) => {
                if (roomPeer.closed || room.evicted) return;
                this.#handleBinaryFrame(room, roomPeer, frame);
            },
            receiveText: (frame: string) => {
                if (roomPeer.closed || room.evicted) return;
                this.#handleTextFrame(room, roomPeer, frame);
            },
            close: async () => {
                await this.#detachPeer(room, roomPeer);
            },
        };
    }

    async closeWorkspace(workspaceId: number, flushBeforeDestroy: boolean): Promise<void> {
        const wsRooms = this.#roomsByWorkspace.get(workspaceId);
        if (wsRooms === undefined || wsRooms.size === 0) return;
        await Promise.allSettled(
            [...wsRooms].map((room) =>
                this.#evictRoom(room, WS_CLOSE_REMOVED, "workspace-closed", flushBeforeDestroy),
            ),
        );
    }

    async closeAll(): Promise<void> {
        this.#closing = true;
        const activeRooms = [...this.#rooms.values()];
        await Promise.allSettled(
            activeRooms.map((room) => this.#evictRoom(room, WS_CLOSE_STOPPING, "service-stopping", true)),
        );
    }

    #roomKey(workspaceId: number, canonicalRelPath: string): string {
        return `${workspaceId}\0${canonicalRelPath}`;
    }

    async #acquireRoom(workspaceId: number, rawPath: string): Promise<LiveRoom> {
        const initialRead = await this.#workspaceFiles.read({ workspaceId, path: rawPath });
        if (!initialRead.writable) {
            throw roomFailure(
                "member-read-only",
                403,
                `The mounted member '${initialRead.path}' is read-only.`,
                { path: initialRead.path },
            );
        }
        const key = this.#roomKey(workspaceId, initialRead.path);
        const existing = this.#rooms.get(key);
        if (existing !== undefined && !existing.evicted) {
            return existing;
        }
        const pending = this.#pendingOpens.get(key);
        if (pending !== undefined) {
            return pending;
        }
        const creation = this.#createRoom(key, workspaceId, initialRead);
        this.#pendingOpens.set(key, creation);
        try {
            return await creation;
        } finally {
            if (this.#pendingOpens.get(key) === creation) {
                this.#pendingOpens.delete(key);
            }
        }
    }

    async #createRoom(
        key: string,
        workspaceId: number,
        initial: {
            readonly path: string;
            readonly mimetype: string;
            readonly content: string;
            readonly revision: WorkspaceFileRevision;
        },
    ): Promise<LiveRoom> {
        const { logicalText, eol } = splitTrailingEol(initial.content);
        const doc = new Y.Doc();
        const ytext = doc.getText("content");
        if (logicalText.length > 0) {
            ytext.insert(0, logicalText);
        }
        const awareness = new awarenessProtocol.Awareness(doc);
        awareness.setLocalState(null);
        const checkTimer: unknown = Reflect.get(awareness, "_checkInterval");
        if (
            typeof checkTimer === "object"
            && checkTimer !== null
            && "unref" in checkTimer
            && typeof checkTimer.unref === "function"
        ) {
            checkTimer.unref();
        }

        const room: LiveRoom = {
            key,
            workspaceId,
            path: initial.path,
            epoch: randomUUID(),
            mimetype: initial.mimetype,
            doc,
            ytext,
            awareness,
            peers: new Set<RoomPeer>(),
            eol,
            lastFlushedLogicalText: logicalText,
            lastFlushedDiskText: initial.content,
            lastFlushedRevision: initial.revision,
            currentUtf8Bytes: Buffer.byteLength(initial.content, "utf8"),
            dirty: false,
            dirtyActor: undefined,
            flushTimer: null,
            flushPromise: null,
            flushQueued: false,
            selfWriteDepth: 0,
            idleTimer: null,
            watcher: null,
            syncChain: Promise.resolve(false),
            externalSyncInFlight: false,
            externalSyncQueued: false,
            evicted: false,
        };

        doc.on("update", (update: Uint8Array, origin: unknown) => {
            if (room.evicted) return;
            const currentLogical = room.ytext.toJSON();
            const currentDisk = joinTrailingEol(currentLogical, room.eol);
            room.currentUtf8Bytes = Buffer.byteLength(currentDisk, "utf8");
            const frame = encodeSyncUpdate(update);
            for (const peer of room.peers) {
                if (peer === origin || peer.closed) continue;
                this.#sendBinary(peer, frame);
            }
            if (origin !== "disk-sync") {
                room.dirty = currentDisk !== room.lastFlushedDiskText;
                if (this.#isRoomPeer(origin) && origin.actor !== null) {
                    room.dirtyActor = origin.actor;
                }
                if (room.dirty) {
                    this.#scheduleDebouncedFlush(room);
                }
                this.#armIdleTimer(room);
            }
        });

        awareness.on(
            "update",
            (
                changes: { readonly added: number[]; readonly updated: number[]; readonly removed: number[] },
                origin: unknown,
            ) => {
                if (room.evicted) return;
                const changed = [...changes.added, ...changes.updated, ...changes.removed];
                if (changed.length === 0) return;
                const frame = encodeAwarenessFrame(room.awareness, changed);
                for (const peer of room.peers) {
                    if (peer === origin || peer.closed) continue;
                    this.#sendBinary(peer, frame);
                }
            },
        );

        const canonical = await this.#workspaceFiles.resolveCanonicalPath(workspaceId, initial.path);
        if (canonical !== null) {
            this.#attachFileWatcher(room, canonical);
        }

        this.#rooms.set(key, room);
        let wsSet = this.#roomsByWorkspace.get(workspaceId);
        if (wsSet === undefined) {
            wsSet = new Set<LiveRoom>();
            this.#roomsByWorkspace.set(workspaceId, wsSet);
        }
        wsSet.add(room);
        return room;
    }

    #attachFileWatcher(room: LiveRoom, canonicalPath: string): void {
        const targetDir = dirname(canonicalPath);
        const targetBase = basename(canonicalPath);
        try {
            const watcher = watch(targetDir, { persistent: false }, (_eventType, filename) => {
                if (
                    room.evicted
                    || room.selfWriteDepth > 0
                    || (this.#workspaceMutationDepth.get(room.workspaceId) ?? 0) > 0
                ) {
                    return;
                }
                if (filename !== null && filename !== targetBase) return;
                this.#triggerExternalDiskCheck(room);
            });
            watcher.on("error", () => {
                try {
                    watcher.close();
                } catch { /* ignore */ }
                if (room.watcher === watcher) room.watcher = null;
            });
            room.watcher = watcher;
        } catch {
            room.watcher = null;
        }
    }

    #triggerExternalDiskCheck(room: LiveRoom): void {
        if (room.evicted) return;
        if (room.externalSyncInFlight) {
            room.externalSyncQueued = true;
            return;
        }
        room.externalSyncInFlight = true;
        queueMicrotask(() => {
            void (async () => {
                try {
                    do {
                        room.externalSyncQueued = false;
                        if (
                            room.evicted
                            || room.selfWriteDepth > 0
                            || (this.#workspaceMutationDepth.get(room.workspaceId) ?? 0) > 0
                        ) {
                            break;
                        }
                        const changed = await this.#enqueueRoomDiskSync(room, "external");
                        if (changed) {
                            this.#notifyFileChanged?.({
                                workspaceId: room.workspaceId,
                                paths: [room.path],
                                source: "external",
                                event: "write",
                            });
                        }
                    } while (room.externalSyncQueued && !room.evicted);
                } finally {
                    room.externalSyncInFlight = false;
                }
            })();
        });
    }

    #isRoomPeer(value: unknown): value is RoomPeer {
        return typeof value === "object" && value !== null && "peer" in value && "ownedClientIds" in value;
    }

    #handleBinaryFrame(room: LiveRoom, sender: RoomPeer, frame: Uint8Array): void {
        if (frame.byteLength === 0) return;
        const editMax = this.#workspaceFiles.effectiveEditMaxBytes();
        if (editMax >= 0 && frame.byteLength > editMax * 2 + 65_536) {
            this.#sendJson(sender, {
                type: "error",
                problem: roomProblem(
                    "file-edit-limit",
                    413,
                    `Live collaborative frame (${frame.byteLength} bytes) exceeds the ${editMax}-byte inline editor limit.`,
                    { path: room.path, observedBytes: frame.byteLength, maximumBytes: editMax },
                ),
            });
            return;
        }

        let decoder: decoding.Decoder;
        let msgType: number;
        try {
            decoder = decoding.createDecoder(frame);
            msgType = decoding.readVarUint(decoder);
        } catch {
            this.#sendJson(sender, {
                type: "error",
                problem: roomProblem("invalid-live-frame", 400, "Malformed live collaborative binary frame.", {
                    path: room.path,
                }),
            });
            return;
        }

        if (msgType === MSG_SYNC) {
            this.#handleSyncFrame(room, sender, decoder, editMax);
            return;
        }
        if (msgType === MSG_AWARENESS) {
            this.#handleAwarenessFrame(room, sender, decoder);
            return;
        }
        this.#sendJson(sender, {
            type: "error",
            problem: roomProblem("unknown-live-frame", 400, `Unsupported live frame opcode ${msgType}.`, {
                path: room.path,
            }),
        });
    }

    #handleSyncFrame(
        room: LiveRoom,
        sender: RoomPeer,
        decoder: decoding.Decoder,
        editMax: number,
    ): void {
        let syncType: number;
        try {
            syncType = decoding.readVarUint(decoder);
        } catch {
            this.#sendJson(sender, {
                type: "error",
                problem: roomProblem("invalid-live-frame", 400, "Malformed Yjs sync header.", {
                    path: room.path,
                }),
            });
            return;
        }

        if (syncType === SYNC_STEP_1) {
            try {
                const reply = encoding.createEncoder();
                encoding.writeVarUint(reply, MSG_SYNC);
                syncProtocol.readSyncStep1(decoder, reply, room.doc);
                this.#sendBinary(sender, encoding.toUint8Array(reply));
            } catch {
                this.#sendJson(sender, {
                    type: "error",
                    problem: roomProblem("invalid-live-frame", 400, "Malformed Yjs syncStep1 payload.", {
                        path: room.path,
                    }),
                });
            }
            return;
        }

        if (syncType !== SYNC_STEP_2 && syncType !== SYNC_UPDATE) {
            this.#sendJson(sender, {
                type: "error",
                problem: roomProblem("invalid-live-frame", 400, `Unsupported Yjs sync subtype ${syncType}.`, {
                    path: room.path,
                }),
            });
            return;
        }

        let update: Uint8Array;
        try {
            update = decoding.readVarUint8Array(decoder);
        } catch {
            this.#sendJson(sender, {
                type: "error",
                problem: roomProblem("invalid-live-frame", 400, "Malformed Yjs update payload.", {
                    path: room.path,
                }),
            });
            return;
        }

        if (update.byteLength === 0) return;

        const validation = this.#validateTextOnlyUpdate(room, update, editMax);
        if (!validation.ok) {
            this.#sendJson(sender, { type: "error", problem: validation.problem });
            const resync = encoding.createEncoder();
            encoding.writeVarUint(resync, MSG_SYNC);
            syncProtocol.writeSyncStep2(resync, room.doc);
            this.#sendBinary(sender, encoding.toUint8Array(resync));
            return;
        }

        this.#noteActivity?.();
        try {
            Y.applyUpdate(room.doc, update, sender);
        } catch {
            this.#sendJson(sender, {
                type: "error",
                problem: roomProblem("invalid-live-frame", 400, "Failed to apply Yjs update.", {
                    path: room.path,
                }),
            });
        }
    }

    #validateTextOnlyUpdate(
        room: LiveRoom,
        update: Uint8Array,
        editMax: number,
    ): { readonly ok: true } | { readonly ok: false; readonly problem: ProblemDetails } {
        let decoded: ReturnType<typeof Y.decodeUpdate>;
        try {
            decoded = Y.decodeUpdate(update);
        } catch {
            return {
                ok: false,
                problem: roomProblem("invalid-live-frame", 400, "Malformed Yjs update structure.", {
                    path: room.path,
                }),
            };
        }

        let addedUtf8Bytes = 0;
        for (const struct of decoded.structs) {
            if (struct instanceof Y.GC || struct instanceof Y.Skip) {
                continue;
            }
            if (!(struct instanceof Y.Item)) {
                return {
                    ok: false,
                    problem: roomProblem(
                        "binary-write-unsupported",
                        415,
                        "Live collaborative file rooms accept UTF-8 plain text on 'content' only.",
                        { path: room.path },
                    ),
                };
            }
            const rawParent: unknown = struct.parent;
            const validParent = rawParent === "content"
                || (rawParent === null && (struct.origin !== null || struct.rightOrigin !== null));
            if (
                !validParent
                || struct.parentSub !== null
                || !(struct.content instanceof Y.ContentString)
                || typeof struct.content.str !== "string"
                || !struct.content.str.isWellFormed()
            ) {
                return {
                    ok: false,
                    problem: roomProblem(
                        "binary-write-unsupported",
                        415,
                        "Live collaborative file rooms accept UTF-8 plain text on 'content' only.",
                        { path: room.path },
                    ),
                };
            }
            addedUtf8Bytes += Buffer.byteLength(struct.content.str, "utf8");
        }

        if (editMax >= 0 && room.currentUtf8Bytes + addedUtf8Bytes > editMax) {
            const scratch = new Y.Doc();
            try {
                Y.applyUpdate(scratch, Y.encodeStateAsUpdate(room.doc));
                Y.applyUpdate(scratch, update);
                if (scratch.share.size > 1 || (scratch.share.size === 1 && !scratch.share.has("content"))) {
                    return {
                        ok: false,
                        problem: roomProblem(
                            "binary-write-unsupported",
                            415,
                            "Live collaborative file rooms accept UTF-8 plain text on 'content' only.",
                            { path: room.path },
                        ),
                    };
                }
                const projectedBytes = Buffer.byteLength(
                    joinTrailingEol(scratch.getText("content").toJSON(), room.eol),
                    "utf8",
                );
                if (projectedBytes > editMax) {
                    return {
                        ok: false,
                        problem: roomProblem(
                            "file-edit-limit",
                            413,
                            `Content for '${room.path}' (${projectedBytes} bytes) exceeds the ${editMax}-byte inline editor limit.`,
                            {
                                path: room.path,
                                observedBytes: projectedBytes,
                                maximumBytes: editMax,
                            },
                        ),
                    };
                }
            } catch {
                return {
                    ok: false,
                    problem: roomProblem("invalid-live-frame", 400, "Malformed Yjs update structure.", {
                        path: room.path,
                    }),
                };
            } finally {
                scratch.destroy();
            }
        }

        return { ok: true };
    }

    #handleAwarenessFrame(room: LiveRoom, sender: RoomPeer, decoder: decoding.Decoder): void {
        let rawPayload: Uint8Array;
        try {
            rawPayload = decoding.readVarUint8Array(decoder);
        } catch {
            return;
        }
        let inner: decoding.Decoder;
        let entryCount: number;
        try {
            inner = decoding.createDecoder(rawPayload);
            entryCount = decoding.readVarUint(inner);
        } catch {
            return;
        }

        const acceptedEntries: Array<{ readonly clientId: number; readonly clock: number; readonly stateJson: string }> = [];
        for (let i = 0; i < entryCount; i += 1) {
            let clientId: number;
            let clock: number;
            let rawJson: string;
            try {
                clientId = decoding.readVarUint(inner);
                clock = decoding.readVarUint(inner);
                rawJson = decoding.readVarString(inner);
            } catch {
                return;
            }
            const claimedElsewhere = [...room.peers].some(
                (other) => other !== sender && !other.closed && other.ownedClientIds.has(clientId),
            );
            if (claimedElsewhere) continue;
            sender.ownedClientIds.add(clientId);

            let parsed: unknown;
            try {
                parsed = JSON.parse(rawJson);
            } catch {
                continue;
            }
            if (parsed === null) {
                acceptedEntries.push({ clientId, clock, stateJson: "null" });
                continue;
            }
            if (!isRecord(parsed)) continue;

            const rawUser = isRecord(parsed.user) ? parsed.user : {};
            const verifiedOrCleanName = sender.actor !== null
                ? sender.actor
                : sender.authenticated
                    ? "Collaborator"
                    : typeof rawUser.name === "string" && rawUser.name.trim().length > 0
                        ? rawUser.name.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 64)
                        : "Collaborator";
            const safeColor = typeof rawUser.color === "string" && /^#[0-9a-fA-F]{6}$/u.test(rawUser.color)
                ? rawUser.color
                : "#148800";
            const safeColorLight = typeof rawUser.colorLight === "string" && /^#[0-9a-fA-F]{6,8}$/u.test(rawUser.colorLight)
                ? rawUser.colorLight
                : `${safeColor}33`;
            const sanitized = {
                ...(parsed.cursor !== undefined ? { cursor: parsed.cursor } : {}),
                user: {
                    name: verifiedOrCleanName,
                    color: safeColor,
                    colorLight: safeColorLight,
                },
            };
            acceptedEntries.push({
                clientId,
                clock,
                stateJson: JSON.stringify(sanitized),
            });
        }

        if (acceptedEntries.length === 0) return;
        const sanitizedOut = encoding.createEncoder();
        encoding.writeVarUint(sanitizedOut, acceptedEntries.length);
        for (const entry of acceptedEntries) {
            encoding.writeVarUint(sanitizedOut, entry.clientId);
            encoding.writeVarUint(sanitizedOut, entry.clock);
            encoding.writeVarString(sanitizedOut, entry.stateJson);
        }
        try {
            awarenessProtocol.applyAwarenessUpdate(
                room.awareness,
                encoding.toUint8Array(sanitizedOut),
                sender,
            );
            this.#armIdleTimer(room);
        } catch { /* ignore malformed awareness state */ }
    }

    #handleTextFrame(room: LiveRoom, sender: RoomPeer, rawText: string): void {
        let parsed: unknown;
        try {
            parsed = JSON.parse(rawText);
        } catch {
            this.#sendJson(sender, {
                type: "error",
                problem: roomProblem("invalid-live-control", 400, "Live control message must be valid JSON.", {
                    path: room.path,
                }),
            });
            return;
        }
        if (!isRecord(parsed) || typeof parsed.type !== "string") return;
        if (parsed.type === "flush") {
            void this.#flushRoomNow(room);
        }
    }

    #scheduleDebouncedFlush(room: LiveRoom): void {
        if (room.evicted) return;
        if (room.flushTimer !== null) {
            clearTimeout(room.flushTimer);
            room.flushTimer = null;
        }
        const flushDelay = WorkspaceFiles.roomFlushMs();
        const timer = setTimeout(() => {
            room.flushTimer = null;
            void this.#runSingleFlightFlush(room);
        }, flushDelay);
        timer.unref?.();
        room.flushTimer = timer;
    }

    async #flushRoomNow(room: LiveRoom): Promise<void> {
        if (room.flushTimer !== null) {
            clearTimeout(room.flushTimer);
            room.flushTimer = null;
        }
        await this.#runSingleFlightFlush(room);
    }

    async #runSingleFlightFlush(room: LiveRoom): Promise<void> {
        if (room.flushPromise !== null) {
            room.flushQueued = true;
            await room.flushPromise;
            return;
        }
        const run = (async () => {
            do {
                room.flushQueued = false;
                await this.#executeFlushPass(room);
            } while (room.flushQueued && !room.evicted);
        })();
        room.flushPromise = run;
        try {
            await run;
        } finally {
            if (room.flushPromise === run) {
                room.flushPromise = null;
            }
            if (!room.evicted) {
                this.#armIdleTimer(room);
            }
        }
    }

    async #executeFlushPass(room: LiveRoom): Promise<void> {
        const snapshotDisk = joinTrailingEol(room.ytext.toJSON(), room.eol);
        if (snapshotDisk === room.lastFlushedDiskText) {
            room.dirty = false;
            return;
        }
        const actor = room.dirtyActor;

        for (let pass = 0; pass < 2; pass += 1) {
            const logicalToWrite = room.ytext.toJSON();
            const diskToWrite = joinTrailingEol(logicalToWrite, room.eol);
            if (diskToWrite === room.lastFlushedDiskText) {
                room.dirty = false;
                return;
            }
            room.selfWriteDepth += 1;
            try {
                const written = await this.#workspaceFiles.write({
                    workspaceId: room.workspaceId,
                    path: room.path,
                    content: diskToWrite,
                    expectedRevision: room.lastFlushedRevision,
                    ...(actor !== undefined ? { actor } : {}),
                });
                room.lastFlushedLogicalText = logicalToWrite;
                room.lastFlushedDiskText = diskToWrite;
                room.lastFlushedRevision = written.revision;
                room.mimetype = written.mimetype;
                room.dirty = joinTrailingEol(room.ytext.toJSON(), room.eol) !== room.lastFlushedDiskText;
                if (!room.dirty) {
                    room.dirtyActor = undefined;
                }
                this.#broadcastJson(room, {
                    type: "flushed",
                    revision: written.revision,
                    sizeBytes: written.sizeBytes,
                });
                if (room.dirty && !room.evicted) {
                    this.#scheduleDebouncedFlush(room);
                }
                return;
            } catch (cause) {
                const problem = Problems.fromError(cause);
                if (problem?.status === 412 && pass === 0) {
                    await this.#enqueueRoomDiskSync(room, "external");
                    continue;
                }
                const reported = problem ?? roomProblem(
                    "write-failed",
                    500,
                    `Failed to flush '${room.path}' to disk.`,
                    { path: room.path },
                );
                this.#broadcastJson(room, {
                    type: "flush-error",
                    problem: reported,
                });
                return;
            } finally {
                room.selfWriteDepth -= 1;
            }
        }
    }

    #enqueueRoomDiskSync(
        room: LiveRoom,
        source: "model" | "client" | "external",
        actor?: string,
    ): Promise<boolean> {
        const next = room.syncChain
            .catch(() => false)
            .then(() => this.#syncRoomFromDisk(room, source, actor));
        room.syncChain = next;
        return next;
    }

    async #syncRoomFromDisk(
        room: LiveRoom,
        source: "model" | "client" | "external",
        actor?: string,
    ): Promise<boolean> {
        if (room.evicted) return false;
        let diskRead;
        try {
            diskRead = await this.#workspaceFiles.read({
                workspaceId: room.workspaceId,
                path: room.path,
            });
        } catch (cause) {
            const problem = Problems.fromError(cause);
            if (problem?.status === 404) {
                this.#broadcastJson(room, {
                    type: "external-change",
                    event: "delete",
                    source,
                    ...(actor !== undefined ? { actor } : {}),
                });
                await this.#evictRoom(room, WS_CLOSE_REMOVED, "file-deleted", false);
            }
            return false;
        }

        if (revisionsMatch(diskRead.revision, room.lastFlushedRevision)) {
            return false;
        }

        const parsedDisk = splitTrailingEol(diskRead.content);
        const currentRoomLogical = room.ytext.toJSON();
        const mergedLogical = mergeConcurrentRoomAndDisk(
            room.lastFlushedLogicalText,
            currentRoomLogical,
            parsedDisk.logicalText,
        );
        if (diskRead.content.length > 0) {
            room.eol = parsedDisk.eol;
        }
        room.lastFlushedLogicalText = parsedDisk.logicalText;
        room.lastFlushedDiskText = diskRead.content;
        room.lastFlushedRevision = diskRead.revision;
        room.mimetype = diskRead.mimetype;

        if (mergedLogical !== currentRoomLogical) {
            room.doc.transact(() => {
                applyMinimalYTextDiff(room.ytext, mergedLogical);
            }, "disk-sync");
        }

        room.dirty = joinTrailingEol(room.ytext.toJSON(), room.eol) !== room.lastFlushedDiskText;
        if (room.dirty && !room.evicted) {
            this.#scheduleDebouncedFlush(room);
        }

        this.#broadcastJson(room, {
            type: "external-change",
            event: "write",
            source,
            revision: diskRead.revision,
            ...(actor !== undefined ? { actor } : {}),
        });
        return true;
    }

    #armIdleTimer(room: LiveRoom): void {
        if (room.idleTimer !== null) {
            clearTimeout(room.idleTimer);
            room.idleTimer = null;
        }
        if (room.evicted || room.peers.size === 0) return;
        const idleWindow = WorkspaceFiles.roomIdleMs();
        if (idleWindow < 0) return;
        const timer = setTimeout(() => {
            room.idleTimer = null;
            if (room.evicted) return;
            if (room.dirty || room.flushTimer !== null || room.flushPromise !== null) {
                void this.#flushRoomNow(room).then(() => {
                    if (!room.evicted && !room.dirty) {
                        void this.#evictRoom(room, WS_CLOSE_IDLE, "room-idle", false);
                    } else if (!room.evicted) {
                        this.#armIdleTimer(room);
                    }
                });
                return;
            }
            void this.#evictRoom(room, WS_CLOSE_IDLE, "room-idle", false);
        }, idleWindow);
        timer.unref?.();
        room.idleTimer = timer;
    }

    async #detachPeer(room: LiveRoom, roomPeer: RoomPeer): Promise<void> {
        if (roomPeer.closed) return;
        roomPeer.closed = true;
        room.peers.delete(roomPeer);
        if (!room.evicted && roomPeer.ownedClientIds.size > 0) {
            try {
                awarenessProtocol.removeAwarenessStates(
                    room.awareness,
                    [...roomPeer.ownedClientIds],
                    roomPeer,
                );
            } catch { /* ignore */ }
        }
        roomPeer.ownedClientIds.clear();

        if (!room.evicted && room.peers.size === 0) {
            await this.#evictRoom(room, WS_CLOSE_IDLE, "last-peer-left", true);
        }
    }

    async #evictRoom(
        room: LiveRoom,
        closeCode: number,
        closeReason: string,
        flushBeforeDestroy: boolean,
    ): Promise<void> {
        if (room.evicted) return;
        room.evicted = true;

        if (room.flushTimer !== null) {
            clearTimeout(room.flushTimer);
            room.flushTimer = null;
        }
        if (room.idleTimer !== null) {
            clearTimeout(room.idleTimer);
            room.idleTimer = null;
        }
        if (room.watcher !== null) {
            try {
                room.watcher.close();
            } catch { /* ignore */ }
            room.watcher = null;
        }

        this.#rooms.delete(room.key);
        const wsSet = this.#roomsByWorkspace.get(room.workspaceId);
        if (wsSet !== undefined) {
            wsSet.delete(room);
            if (wsSet.size === 0) {
                this.#roomsByWorkspace.delete(room.workspaceId);
            }
        }

        if (flushBeforeDestroy && (room.dirty || room.flushPromise !== null)) {
            await this.#runSingleFlightFlush(room);
        }

        const closingPeers = [...room.peers];
        room.peers.clear();
        for (const p of closingPeers) {
            if (p.closed) continue;
            p.closed = true;
            try {
                p.peer.close(closeCode, closeReason);
            } catch { /* ignore */ }
        }

        try {
            room.awareness.destroy();
        } catch { /* ignore */ }
        try {
            room.doc.destroy();
        } catch { /* ignore */ }
    }

    #sendBinary(target: RoomPeer, frame: Uint8Array): void {
        if (target.closed) return;
        try {
            target.peer.sendBinary(frame);
        } catch { /* socket closing */ }
    }

    #sendJson(target: RoomPeer, payload: Record<string, unknown>): void {
        if (target.closed) return;
        try {
            target.peer.sendText(JSON.stringify(payload));
        } catch { /* socket closing */ }
    }

    #broadcastJson(room: LiveRoom, payload: Record<string, unknown>): void {
        const encoded = JSON.stringify(payload);
        for (const peer of room.peers) {
            if (peer.closed) continue;
            try {
                peer.peer.sendText(encoded);
            } catch { /* socket closing */ }
        }
    }
}
