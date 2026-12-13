#!/usr/bin/env node
// {§mcp-transports} — per-workspace multiplexed parent-death watchdog supervisor.
// plurnk-mcp spawns at most one watchdog per warm workspace with active stdio MCP
// servers so no server (or its grandchildren, e.g. chromium) can outlive the daemon
// without paying one Node V8 heap per configured server:
//
//   - each real server is spawned DETACHED (its own process group) with its own
//     command, args, cwd, and env, so the supervisor can group-kill any server tree;
//   - per-stream close forwards stdin EOF to that server alone and gives it a bounded
//     graceful exit before group-SIGKILLing its tree;
//   - parent death (stdin close with dead/reparented parent, or ppid poll covering
//     SIGKILL of the daemon) immediately group-SIGKILLs all supervised trees.
//
// Usage (internal): mcp-watchdog.mjs <ppid>
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const parentPid = args.length === 1 ? Number(args[0]) : Number.NaN;
if (!Number.isSafeInteger(parentPid) || parentPid <= 1) {
    process.stderr.write("mcp-watchdog: usage: mcp-watchdog.mjs <ppid>\n");
    process.exit(64);
}

const initialPpid = process.ppid;
const SHUTDOWN_GRACE_MS = 2_000;
const PARENT_POLL_MS = 2_000;

// Frame opcodes (9-octet header: op u8, streamId u32 BE, payloadLength u32 BE).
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

const entries = new Map();
let stdinClosed = false;
let exiting = false;

const alive = () => {
    if (initialPpid === parentPid && process.ppid !== parentPid) return false;
    try {
        process.kill(parentPid, 0);
        return true;
    } catch {
        return false;
    }
};

const killEntryGroup = (entry) => {
    const pid = entry.child.pid;
    if (pid === undefined) return;
    try {
        process.kill(-pid, "SIGKILL");
    } catch {
        // process group already exited
    }
};

const sendFrame = (op, streamId, payload) => {
    if (exiting || process.stdout.destroyed) return;
    const header = Buffer.allocUnsafe(9);
    header.writeUInt8(op, 0);
    header.writeUInt32BE(streamId >>> 0, 1);
    header.writeUInt32BE(payload.length >>> 0, 5);
    process.stdout.write(header);
    if (payload.length > 0) {
        process.stdout.write(payload);
    }
};

const sendJson = (op, streamId, value) => {
    sendFrame(op, streamId, Buffer.from(JSON.stringify(value), "utf8"));
};

const poll = setInterval(() => {
    if (!alive()) dieAll(0);
}, PARENT_POLL_MS);
poll.unref();

const maybeRetire = () => {
    if (!exiting && stdinClosed && entries.size === 0) {
        exiting = true;
        clearInterval(poll);
        process.exit(0);
    }
};

const closeEntryGracefully = (entry) => {
    if (entry.state !== "running") return;
    entry.state = "closing";
    try {
        entry.child.stdin?.end();
    } catch {
        // stdin already closed
    }
    entry.grace = setTimeout(() => {
        killEntryGroup(entry);
    }, SHUTDOWN_GRACE_MS);
};

const dieAll = (code = 0) => {
    if (exiting) return;
    exiting = true;
    clearInterval(poll);
    for (const entry of entries.values()) {
        clearTimeout(entry.grace);
        killEntryGroup(entry);
    }
    entries.clear();
    process.exit(code);
};

const handleSpawn = (streamId, payload) => {
    let spec;
    try {
        spec = JSON.parse(payload.toString("utf8"));
    } catch (error) {
        sendJson(opSpawnError, streamId, {
            message: error instanceof Error ? error.message : String(error),
            code: "EINVAL",
        });
        return;
    }
    const existing = entries.get(streamId);
    if (existing !== undefined) {
        clearTimeout(existing.grace);
        killEntryGroup(existing);
        entries.delete(streamId);
    }
    const stderrMode = spec.stderr === "ignore" ? "ignore" : spec.stderr === "inherit" ? "inherit" : "pipe";
    let child;
    try {
        child = spawn(spec.command, Array.isArray(spec.args) ? spec.args : [], {
            cwd: typeof spec.cwd === "string" && spec.cwd.length > 0 ? spec.cwd : undefined,
            env: spec.env && typeof spec.env === "object" ? spec.env : process.env,
            stdio: ["pipe", "pipe", stderrMode],
            detached: true,
            windowsHide: true,
        });
    } catch (error) {
        sendJson(opSpawnError, streamId, {
            message: error instanceof Error ? error.message : String(error),
            code: error && typeof error === "object" && "code" in error ? error.code : null,
        });
        maybeRetire();
        return;
    }
    const entry = {
        streamId,
        child,
        state: "running",
        grace: undefined,
        settled: false,
    };
    entries.set(streamId, entry);

    child.once("spawn", () => {
        if (entry.settled) return;
        const pidBuf = Buffer.allocUnsafe(4);
        pidBuf.writeUInt32BE((child.pid ?? 0) >>> 0, 0);
        sendFrame(opSpawned, streamId, pidBuf);
    });

    child.once("error", (error) => {
        if (entry.settled) return;
        entry.settled = true;
        clearTimeout(entry.grace);
        killEntryGroup(entry);
        entries.delete(streamId);
        sendJson(opSpawnError, streamId, {
            message: error.message,
            code: "code" in error ? error.code ?? null : null,
        });
        maybeRetire();
    });

    child.stdout?.on("data", (chunk) => {
        if (!entry.settled) sendFrame(opStdout, streamId, chunk);
    });

    child.stderr?.on("data", (chunk) => {
        if (!entry.settled) sendFrame(opStderr, streamId, chunk);
    });

    child.stdin?.on("error", (error) => {
        if (entry.state === "closing" && (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED")) {
            return;
        }
        if (!entry.settled) {
            sendJson(opStdinError, streamId, {
                message: error.message,
                code: error.code ?? null,
            });
        }
    });

    child.once("exit", () => {
        clearTimeout(entry.grace);
        // A server that exits never strands descendants in its process group.
        killEntryGroup(entry);
    });

    child.once("close", (code, signal) => {
        if (entry.settled) return;
        entry.settled = true;
        clearTimeout(entry.grace);
        killEntryGroup(entry);
        entries.delete(streamId);
        sendJson(opClosed, streamId, { code, signal });
        maybeRetire();
    });
};

const handleFrame = (op, streamId, payload) => {
    switch (op) {
        case opSpawn:
            handleSpawn(streamId, payload);
            break;
        case opStdin: {
            const entry = entries.get(streamId);
            if (entry !== undefined && entry.state === "running" && entry.child.stdin && !entry.child.stdin.destroyed) {
                entry.child.stdin.write(payload);
            }
            break;
        }
        case opCloseStdin: {
            const entry = entries.get(streamId);
            if (entry !== undefined) closeEntryGracefully(entry);
            break;
        }
        case opKill: {
            const entry = entries.get(streamId);
            if (entry !== undefined) {
                clearTimeout(entry.grace);
                entry.state = "closing";
                killEntryGroup(entry);
            }
            break;
        }
        default:
            break;
    }
};

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    while (buffer.length >= 9) {
        const op = buffer.readUInt8(0);
        const streamId = buffer.readUInt32BE(1);
        const length = buffer.readUInt32BE(5);
        if (buffer.length < 9 + length) break;
        const payload = buffer.subarray(9, 9 + length);
        buffer = buffer.subarray(9 + length);
        handleFrame(op, streamId, payload);
    }
});

const onInputClosed = () => {
    if (stdinClosed) return;
    stdinClosed = true;
    if (!alive()) {
        dieAll(0);
        return;
    }
    for (const entry of entries.values()) {
        closeEntryGracefully(entry);
    }
    maybeRetire();
};

process.stdin.on("end", onInputClosed);
process.stdin.on("close", onInputClosed);
process.stdin.resume();

for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"]) {
    process.on(signal, () => dieAll(128));
}
