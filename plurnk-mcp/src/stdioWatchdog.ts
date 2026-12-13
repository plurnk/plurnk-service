// {§mcp-transports} — Multiplexed per-workspace stdio MCP watchdog client & Transport.
// Shares at most one `mcp-watchdog.mjs` supervisor process across all stdio MCP servers in a
// warm workspace, retiring the supervisor automatically whenever active leases drop to zero.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { PassThrough, type Readable, type Stream, type Writable } from "node:stream";
import {
    METHOD_NOT_FOUND,
    ReadBuffer,
    serializeMessage,
    type JSONRPCMessage,
    type Transport,
} from "@modelcontextprotocol/client";
import { isRecord } from "@plurnk/plurnk-contracts";

const opSpawn = 1;
const opStdin = 2;
const opCloseStdin = 3;
const opKill = 4;

const opSpawned = 101;
const opSpawnError = 102;
const opStdout = 103;
const opStderr = 104;
const opStdinError = 105;
const opClosed = 106;

const WATCHDOG_PATH = new URL("./mcp-watchdog.mjs", import.meta.url).pathname;

export interface WatchdogStdioParams {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd?: string;
    readonly env: Record<string, string>;
    readonly stderr?: "pipe" | "ignore" | "inherit";
}

interface StreamCallbacks {
    readonly onSpawned: (pid: number) => void;
    readonly onSpawnError: (error: Error) => void;
    readonly onStdout: (chunk: Buffer) => void;
    readonly onStderr: (chunk: Buffer) => void;
    readonly onStdinError: (error: Error) => void;
    readonly onClosed: (code: number | null, signal: string | null) => void;
}

interface StreamHandle {
    readonly streamId: number;
    readonly pid: Promise<number>;
    readonly closed: Promise<void>;
    write(chunk: Buffer): void;
    closeStdin(): Promise<void>;
    kill(): Promise<void>;
}

const toErrnoError = (raw: unknown, fallback: string): Error => {
    const message = isRecord(raw) && typeof raw.message === "string" ? raw.message : fallback;
    const error = new Error(message) as NodeJS.ErrnoException;
    if (isRecord(raw) && typeof raw.code === "string") {
        error.code = raw.code;
    }
    return error;
};

export class StdioWatchdog {
    #proc: ChildProcessByStdio<Writable, Readable, null> | null = null;
    #procExit: Promise<void> | null = null;
    #buffer: Buffer = Buffer.alloc(0);
    #nextStreamId = 1;
    #leases = 0;
    #closed = false;
    readonly #streams = new Map<number, StreamCallbacks>();

    get pid(): number | null {
        return this.#proc?.pid ?? null;
    }

    acquireLease(): () => void {
        if (this.#closed) {
            throw new Error("MCP stdio watchdog is closed.");
        }
        this.#leases += 1;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.#leases = Math.max(0, this.#leases - 1);
            this.#maybeRetireIdle();
        };
    }

    openStream(
        params: WatchdogStdioParams,
        callbacks: {
            readonly onStdout: (chunk: Buffer) => void;
            readonly onStderr: (chunk: Buffer) => void;
            readonly onError: (error: Error) => void;
            readonly onClosed: (code: number | null, signal: string | null) => void;
        },
    ): StreamHandle {
        if (this.#closed) {
            throw new Error("MCP stdio watchdog is closed.");
        }
        const proc = this.#ensureProcess();
        const streamId = this.#nextStreamId++;
        if (this.#nextStreamId > 0x7fff_fffe) this.#nextStreamId = 1;

        let resolvePid!: (pid: number) => void;
        let rejectPid!: (error: Error) => void;
        let pidSettled = false;
        const pid = new Promise<number>((resolve, reject) => {
            resolvePid = (value) => {
                if (pidSettled) return;
                pidSettled = true;
                resolve(value);
            };
            rejectPid = (error) => {
                if (pidSettled) return;
                pidSettled = true;
                reject(error);
            };
        });

        let resolveClosed!: () => void;
        let closeSettled = false;
        const closed = new Promise<void>((resolve) => {
            resolveClosed = () => {
                if (closeSettled) return;
                closeSettled = true;
                resolve();
            };
        });

        this.#streams.set(streamId, {
            onSpawned: (childPid) => {
                resolvePid(childPid);
            },
            onSpawnError: (error) => {
                this.#streams.delete(streamId);
                rejectPid(error);
                resolveClosed();
                this.#maybeRetireIdle();
            },
            onStdout: callbacks.onStdout,
            onStderr: callbacks.onStderr,
            onStdinError: callbacks.onError,
            onClosed: (code, signal) => {
                this.#streams.delete(streamId);
                if (!pidSettled) {
                    rejectPid(new Error(`MCP server exited before spawn completed (code=${String(code)}, signal=${String(signal)}).`));
                }
                resolveClosed();
                callbacks.onClosed(code, signal);
                this.#maybeRetireIdle();
            },
        });

        const payload = Buffer.from(JSON.stringify({
            command: params.command,
            args: [...params.args],
            ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
            env: params.env,
            stderr: params.stderr ?? "pipe",
        }), "utf8");
        this.#writeFrame(proc, opSpawn, streamId, payload);

        return {
            streamId,
            pid,
            closed,
            write: (chunk) => {
                if (!this.#streams.has(streamId) || this.#proc !== proc) return;
                this.#writeFrame(proc, opStdin, streamId, chunk);
            },
            closeStdin: async () => {
                if (this.#streams.has(streamId) && this.#proc === proc) {
                    this.#writeFrame(proc, opCloseStdin, streamId, Buffer.alloc(0));
                }
                await closed;
            },
            kill: async () => {
                if (this.#streams.has(streamId) && this.#proc === proc) {
                    this.#writeFrame(proc, opKill, streamId, Buffer.alloc(0));
                }
                await closed;
            },
        };
    }

    async close(): Promise<void> {
        this.#closed = true;
        this.#leases = 0;
        const proc = this.#proc;
        const procExit = this.#procExit;
        if (proc === null) return;
        for (const streamId of this.#streams.keys()) {
            this.#writeFrame(proc, opCloseStdin, streamId, Buffer.alloc(0));
        }
        try {
            proc.stdin.end();
        } catch {
            // already closed
        }
        if (procExit !== null) {
            await procExit;
        }
    }

    #maybeRetireIdle(): void {
        if (this.#leases > 0 || this.#streams.size > 0 || this.#proc === null) return;
        const proc = this.#proc;
        this.#proc = null;
        this.#procExit = null;
        this.#buffer = Buffer.alloc(0);
        try {
            proc.stdin.end();
        } catch {
            // already ended
        }
    }

    #ensureProcess(): ChildProcessByStdio<Writable, Readable, null> {
        if (this.#proc !== null && this.#proc.exitCode === null && this.#proc.signalCode === null && !this.#proc.stdin.destroyed) {
            return this.#proc;
        }
        this.#buffer = Buffer.alloc(0);
        const proc = spawn(process.execPath, [WATCHDOG_PATH, String(process.pid)], {
            stdio: ["pipe", "pipe", "inherit"],
            windowsHide: true,
        });
        this.#proc = proc;
        proc.stdin.on("error", () => {
            // EPIPE during concurrent teardown is reported through process close.
        });
        proc.stdout.on("data", (chunk: Buffer) => {
            if (this.#proc !== proc && this.#streams.size === 0) return;
            this.#onStdoutData(chunk);
        });
        this.#procExit = new Promise<void>((resolve) => {
            const failActive = (reason: Error): void => {
                if (this.#proc !== proc) {
                    resolve();
                    return;
                }
                this.#proc = null;
                this.#procExit = null;
                this.#buffer = Buffer.alloc(0);
                const pending = [...this.#streams.values()];
                this.#streams.clear();
                for (const cb of pending) {
                    cb.onSpawnError(reason);
                    cb.onClosed(null, "SIGKILL");
                }
                resolve();
            };
            proc.once("error", (err) => {
                failActive(err instanceof Error ? err : new Error(String(err)));
            });
            proc.once("close", (code, signal) => {
                failActive(new Error(`MCP stdio watchdog exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`));
            });
        });
        return proc;
    }

    #writeFrame(
        proc: ChildProcessByStdio<Writable, Readable, null>,
        op: number,
        streamId: number,
        payload: Buffer,
    ): void {
        if (proc.stdin.destroyed || !proc.stdin.writable) return;
        const header = Buffer.allocUnsafe(9);
        header.writeUInt8(op, 0);
        header.writeUInt32BE(streamId >>> 0, 1);
        header.writeUInt32BE(payload.length >>> 0, 5);
        proc.stdin.write(header);
        if (payload.length > 0) {
            proc.stdin.write(payload);
        }
    }

    #onStdoutData(chunk: Buffer): void {
        this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
        while (this.#buffer.length >= 9) {
            const op = this.#buffer.readUInt8(0);
            const streamId = this.#buffer.readUInt32BE(1);
            const length = this.#buffer.readUInt32BE(5);
            if (this.#buffer.length < 9 + length) break;
            const payload = this.#buffer.subarray(9, 9 + length);
            this.#buffer = this.#buffer.subarray(9 + length);
            this.#dispatchFrame(op, streamId, payload);
        }
    }

    #dispatchFrame(op: number, streamId: number, payload: Buffer): void {
        const cb = this.#streams.get(streamId);
        if (cb === undefined) return;
        switch (op) {
            case opSpawned:
                cb.onSpawned(payload.length >= 4 ? payload.readUInt32BE(0) : 0);
                break;
            case opSpawnError: {
                let parsed: unknown;
                try { parsed = JSON.parse(payload.toString("utf8")); } catch { parsed = undefined; }
                cb.onSpawnError(toErrnoError(parsed, "Failed to spawn stdio MCP server."));
                break;
            }
            case opStdout:
                cb.onStdout(Buffer.from(payload));
                break;
            case opStderr:
                cb.onStderr(Buffer.from(payload));
                break;
            case opStdinError: {
                let parsed: unknown;
                try { parsed = JSON.parse(payload.toString("utf8")); } catch { parsed = undefined; }
                cb.onStdinError(toErrnoError(parsed, "Failed writing to stdio MCP server stdin."));
                break;
            }
            case opClosed: {
                let code: number | null = null;
                let signal: string | null = null;
                try {
                    const parsed: unknown = JSON.parse(payload.toString("utf8"));
                    if (isRecord(parsed)) {
                        if (typeof parsed.code === "number") code = parsed.code;
                        if (typeof parsed.signal === "string") signal = parsed.signal;
                    }
                } catch {
                    // use defaults
                }
                cb.onClosed(code, signal);
                break;
            }
            default:
                break;
        }
    }
}

export class WatchdogStdioTransport implements Transport {
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (message: JSONRPCMessage) => void;

    readonly #watchdog: StdioWatchdog;
    readonly #params: WatchdogStdioParams;
    readonly #stderrStream: PassThrough | null;
    #readBuffer = new ReadBuffer();
    #leaseRelease: (() => void) | null = null;
    #stream: StreamHandle | null = null;
    #pid: number | null = null;
    #started = false;
    #closing = false;
    #probing = false;
    #probeStderr: Buffer[] = [];
    #probeRequestId: string | number | null = null;
    #respawnedAfterProbe = false;
    #respawning: Promise<void> | null = null;

    constructor(watchdog: StdioWatchdog, params: WatchdogStdioParams) {
        this.#watchdog = watchdog;
        this.#params = params;
        this.#stderrStream = (params.stderr ?? "pipe") === "pipe" ? new PassThrough() : null;
    }

    get stderr(): Stream | null {
        return this.#stderrStream;
    }

    get pid(): number | null {
        return this.#pid;
    }

    async start(): Promise<void> {
        if (this.#started) {
            throw new Error("WatchdogStdioTransport already started.");
        }
        this.#started = true;
        this.#leaseRelease = this.#watchdog.acquireLease();
        try {
            await this.#spawnStream(true);
        } catch (error) {
            this.#releaseLease();
            throw error;
        }
    }

    async send(message: JSONRPCMessage): Promise<void> {
        if (this.#respawning !== null) {
            await this.#respawning;
        }
        if (this.#stream === null || this.#closing) {
            throw new Error("Not connected");
        }
        if ("method" in message && typeof message.method === "string") {
            if (message.method === "server/discover" && !this.#respawnedAfterProbe && ("id" in message) && (typeof message.id === "string" || typeof message.id === "number")) {
                this.#probing = true;
                this.#probeRequestId = message.id;
            } else {
                this.#probing = false;
                this.#probeRequestId = null;
            }
        }
        const serialized = serializeMessage(message);
        this.#stream.write(Buffer.from(serialized, "utf8"));
    }

    async close(): Promise<void> {
        if (this.#closing) {
            if (this.#stream !== null) await this.#stream.closed;
            return;
        }
        this.#closing = true;
        this.#probing = false;
        this.#probeRequestId = null;
        const respawning = this.#respawning;
        if (respawning !== null) {
            await respawning.catch(() => undefined);
        }
        const current = this.#stream;
        this.#stream = null;
        this.#pid = null;
        this.#readBuffer.clear();
        try {
            if (current !== null) {
                await current.closeStdin();
            }
        } finally {
            this.#releaseLease();
            this.onclose?.();
        }
    }

    async #spawnStream(initialProbeCandidate: boolean): Promise<void> {
        this.#readBuffer.clear();
        this.#probing = initialProbeCandidate;
        this.#probeStderr = [];
        let activeHandle: StreamHandle | null = null;
        const handle = this.#watchdog.openStream(this.#params, {
            onStdout: (chunk) => {
                if (this.#stream !== activeHandle || this.#closing) return;
                this.#readBuffer.append(chunk);
                this.#drainMessages(activeHandle);
            },
            onStderr: (chunk) => {
                if (this.#stream !== activeHandle || this.#closing) return;
                // Buffer pre-session probe stderr so legacy probe-only diagnostics never leak when a probe
                // response arrives, while immediate pre-probe startup crashes still preserve their stderr.
                if (this.#probing) {
                    this.#probeStderr.push(chunk);
                    return;
                }
                this.#stderrStream?.write(chunk);
            },
            onError: (error) => {
                if (this.#stream !== activeHandle || this.#closing) return;
                this.onerror?.(error);
            },
            onClosed: () => {
                if (this.#stream !== activeHandle || this.#closing) return;
                if (this.#probing && !this.#respawnedAfterProbe && this.#probeRequestId !== null) {
                    this.#probeStderr = [];
                    const probeId = this.#probeRequestId;
                    void this.#respawnForLegacySession({
                        jsonrpc: "2.0",
                        id: probeId,
                        error: { code: METHOD_NOT_FOUND, message: "Method not found" },
                    });
                    return;
                }
                if (this.#probeStderr.length > 0) {
                    for (const buffered of this.#probeStderr) {
                        this.#stderrStream?.write(buffered);
                    }
                    this.#probeStderr = [];
                }
                this.#stream = null;
                this.#pid = null;
                this.#releaseLease();
                this.onclose?.();
            },
        });
        activeHandle = handle;
        this.#stream = handle;
        this.#pid = await handle.pid;
    }

    #drainMessages(source: StreamHandle | null): void {
        for (;;) {
            if (this.#stream !== source || this.#closing) return;
            let message: JSONRPCMessage | null;
            try {
                message = this.#readBuffer.readMessage();
            } catch (error) {
                this.onerror?.(error instanceof Error ? error : new Error(String(error)));
                continue;
            }
            if (message === null) break;
            if (this.#probing && this.#probeRequestId !== null && "id" in message && message.id === this.#probeRequestId) {
                this.#probeStderr = [];
                if ("result" in message) {
                    // Modern 2026 server answered server/discover: continue in-place on this process.
                    this.#probing = false;
                    this.#probeRequestId = null;
                    this.onmessage?.(message);
                    continue;
                }
                if ("error" in message && !this.#respawnedAfterProbe) {
                    // Legacy server rejected server/discover: respawn a clean pre-initialize child so probe
                    // stderr stays isolated and legacy servers start on a fresh stdin/stdout stream.
                    void this.#respawnForLegacySession(message);
                    return;
                }
            }
            this.onmessage?.(message);
        }
    }

    #respawnForLegacySession(probeErrorResponse: JSONRPCMessage): Promise<void> {
        this.#respawnedAfterProbe = true;
        this.#probing = false;
        this.#probeRequestId = null;
        const previous = this.#stream;
        this.#stream = null;
        this.#pid = null;
        const pending = (async () => {
            if (previous !== null) {
                void previous.closeStdin().catch(() => undefined);
            }
            if (this.#closing) return;
            await this.#spawnStream(false);
        })().then(
            () => {
                this.#respawning = null;
                if (!this.#closing) {
                    this.onmessage?.(probeErrorResponse);
                }
            },
            (error: unknown) => {
                this.#respawning = null;
                if (!this.#closing) {
                    this.onerror?.(error instanceof Error ? error : new Error(String(error)));
                    this.#releaseLease();
                    this.onclose?.();
                }
            },
        );
        this.#respawning = pending;
        return pending;
    }

    #releaseLease(): void {
        const release = this.#leaseRelease;
        this.#leaseRelease = null;
        release?.();
    }
}
