import { errnoCode, isRecord } from "@plurnk/plurnk-contracts";
import { ErrorDetail as BoundErrorDetail, Knob } from "@plurnk/plurnk-meta";
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { Results } from "@plurnk/plurnk-schemes";
import BaseExecutor from "./BaseExecutor.ts";
import Shell from "./Shell.ts";
import SpawnAccounts from "./SpawnAccount.ts";
import SpawnLauncher from "./SpawnLauncher.ts";
import { CommandSyntaxError, tokenizeArgv } from "./tokenizeArgv.ts";
import type { ChannelDecl, Effect, ExecArgs, ExecResult, RuntimeAvailability, SpawnArgs } from "./types.ts";

export const ERROR_DETAIL_LIMIT = "PLURNK_EXECS_ERROR_DETAIL_LIMIT";
export const PIPE_DRAIN_MS = "PLURNK_EXECS_PIPE_DRAIN_MS";

// {§env-knob} — this package's bound, shared by the executors built on it.
export const ErrorDetail = new BoundErrorDetail(ERROR_DETAIL_LIMIT);

// Spawn-argument recipes used internally by SubprocessExecutor.
export class Runtime {
    static resolve(runtime: string, command: string, target: string | null = null): SpawnArgs {
        // {§executor-subprocess} `sh` runs the environment's shell.
        const shell = runtime === "" || runtime === "sh";
        const cmd = shell ? Shell.current().path : runtime === "js" ? "node" : runtime;
        // With a target the program IS the target and the body is its arguments,
        // tokenized by shell quoting ({§executor-subprocess}, {§executor-contract}).
        // Every interpreter reads one script file; neither shell command parsing nor an executable bit is required.
        if (target !== null) {
            return { cmd, args: [target, ...tokenizeArgv(command)], useShell: false };
        }
        if (shell) return { cmd, args: ["-c", command], useShell: false };
        if (runtime === "js") return { cmd: "node", args: ["-e", command], useShell: false };
        if (runtime === "python3") return { cmd: "python3", args: ["-c", command], useShell: false };
        // Subclasses normally override spawnArgs for additional runtimes.
        return { cmd: runtime, args: ["-c", command], useShell: false };
    }
}

// KILL signal: an abort reason carrying `{ signal }` (a Unix signal name or
// number) delivers exactly that signal, once, fire-and-forget — no escalation;
// the model asked for a specific code. Absent → null → the polite default.
const isSignalName = (value: string): value is NodeJS.Signals => Object.hasOwn(constants.signals, value);
const overrideSignal = (reason: unknown): NodeJS.Signals | number | null => {
    const sig = isRecord(reason) ? reason.signal : undefined;
    if (typeof sig === "number") return sig;
    return typeof sig === "string" && isSignalName(sig) ? sig : null;
};

// Loop-end housekeeping: an abort reason marked `{ housekeeping: true, graceMs }`
// (the consumer's loop-completion teardown) escalates the polite SIGHUP to a hard
// SIGKILL after `graceMs` — the consumer's grace, sourced from its config, never
// a magic number here. Absent → null → no reap (a plain KILL is fire-and-forget).
const housekeepingGrace = (reason: unknown): number | null => {
    const r = isRecord(reason) ? reason : undefined;
    return r?.housekeeping === true && typeof r.graceMs === "number" ? r.graceMs : null;
};

// Concrete BaseExecutor for subprocess runtimes. It streams stdout and stderr,
// honors cancellation, and reports the exit code. Runtime packages subclass it
// to claim tags and provide spawn recipes.
export default class SubprocessExecutor extends BaseExecutor {
    get channels(): Readonly<Record<string, ChannelDecl>> {
        return {
            stdout: { mimetype: "text/stream" },
            stderr: { mimetype: "text/stream" },
        };
    }

    // The executable this runtime depends on, for probe(). `null` = nothing to
    // check (always available — e.g. js, where the daemon already IS the
    // runtime). Subclasses naming an external interpreter override this.
    protected get binary(): string | null {
        return null;
    }

    // Subprocess runtimes execute code on the host — always `host`.
    override effect(_target: string | null): Effect {
        return "host";
    }

    override async probe(signal?: AbortSignal): Promise<RuntimeAvailability> {
        const bin = this.binary;
        if (bin === null) return { available: true };
        if (signal?.aborted) return { available: false };
        const wrapped = SpawnLauncher.wrap(bin, ["--version"], false, process.env, Shell.SYSTEM);
        // No internal deadline — the per-probe timeout is the consumer's
        // ({§executor-results}), handed in as `signal`. We pass it to spawn so a
        // resolved or
        // timed-out probe REAPS its child at once; no in-flight `--version` write
        // can EPIPE after host teardown. stdin/stderr are
        // /dev/null'd — only stdout is read, for the version detail.
        return new Promise<RuntimeAvailability>((resolve) => {
            let settled = false;
            const done = (r: RuntimeAvailability): void => { if (!settled) { settled = true; resolve(r); } };
            let out = "";
            // {§executor-policy} — probed as the account and launcher the runtime will run under.
            const child = spawn(wrapped.cmd, wrapped.args, { signal, stdio: ["ignore", "pipe", "ignore"], ...SpawnAccounts.options() });
            child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
            child.on("error", (err) => done(errnoCode(err) === "ABORT_ERR"
                ? { available: false }
                : { available: false, detail: `${bin} not found on PATH` }));
            child.on("close", (code) => done(code === 0
                ? { available: true, detail: ErrorDetail.preview(out.trim().split("\n")[0]) || undefined }
                : { available: false, detail: `${bin} --version exited ${code}` }));
        });
    }

    // Translate the matched tag + command + target into spawn args. Default
    // delegates to Runtime.resolve (sh/js/python3); subclasses with their own
    // interpreter table (e.g. the common-REPL harness) override this — and so
    // inherit run()'s streaming + process-group abort handling rather than
    // reimplementing it. When `target` is set, the body is tokenized into argv
    // ({§executor-subprocess}, {§executor-contract}).
    protected spawnArgs(runtime: string, command: string, target: string | null): SpawnArgs {
        return Runtime.resolve(runtime, command, target);
    }

    run({ runtime, body, cwd, target, env, signal, write, setState }: ExecArgs): Promise<ExecResult> {
        let spawnArgs: SpawnArgs;
        try {
            spawnArgs = this.spawnArgs(runtime, body, target);
        } catch (cause) {
            if (!(cause instanceof CommandSyntaxError)) throw cause;
            setState("stdout", "errored");
            setState("stderr", "errored");
            return Promise.resolve(Results.failure(
                "executor:subprocess",
                "invalid-command",
                400,
                `Could not parse the '${runtime}' command: ${ErrorDetail.preview(cause)}.`,
                { exitCode: -1 },
                {
                    runtime,
                    stage: "input-validation",
                    ...(cause.recovery === null ? {} : { recovery: cause.recovery }),
                    retryable: false,
                },
            ));
        }
        const { cmd, args, useShell, stdin } = spawnArgs;
        const pipeDrainMs = Knob.integer(PIPE_DRAIN_MS, 0);
        return new Promise<ExecResult>((resolve) => {
            // Already cancelled before we start — don't launch a doomed process.
            if (signal.aborted) {
                setState("stdout", "errored");
                setState("stderr", "errored");
                resolve(Results.failure(
                    "executor:subprocess",
                    "cancelled",
                    499,
                    `Execution of '${runtime}' was cancelled before it started.`,
                    { exitCode: -1 },
                    {
                        runtime,
                        stage: "execution",
                        retryable: false,
                    },
                ));
                return;
            }

            let settled = false;
            let killTimer: NodeJS.Timeout | undefined;
            let exitWatchTimer: NodeJS.Timeout | undefined;
            let abortDrainTimer: NodeJS.Timeout | undefined;
            let exitStatus: { readonly code: number | null; readonly terminatedBy: NodeJS.Signals | null } | null = null;

            // `detached` makes the child its own process-group leader, so abort
            // can signal the WHOLE group (`-pid`) — reaching shell grandchildren
            // (e.g. the `sleep` in `sh -c "sleep 30"`) that a bare SIGTERM to the
            // direct child orphans, leaking the process and its stdout pipe. We
            // drive cancellation manually rather than via spawn's `signal`
            // option, which only kills the direct child ({§executor-subprocess}).
            // env: consumer-scoped when provided (drops plurnk's own secrets,
            // {§execution-output-identity}); host env inherited when absent.
            // fd0: a provided stdin body gets a pipe (written + EOF'd below); NO
            // stdin body gets /dev/null, never a dangling open pipe. A bare
            // interpreter reached through a generic runtime reads its program from
            // fd0 — an unclosed pipe there
            // never EOFs, so the child blocks in the kernel (unix_stream_read) and
            // the exec obligation never resolves: the loop hangs until a client
            // cancel. /dev/null delivers immediate EOF, so it fails fast instead.
            // (The probe path already uses this discipline; matches it.)
            // {§executor-policy} — the child runs under the host-configured launcher and account,
            // never trusting per-statement `env` to alter host confinement.
            const wrapped = SpawnLauncher.wrap(
                cmd,
                args,
                useShell,
                process.env,
                Shell.current().path,
            );
            const child = spawn(wrapped.cmd, wrapped.args, {
                stdio: [stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
                shell: wrapped.useShell, cwd: cwd ?? undefined, env: SpawnAccounts.environment(env ?? process.env), detached: true,
                ...SpawnAccounts.options(),
            });

            // Filter-style runtimes feed their program/input via stdin; closing
            // it also delivers EOF (awk BEGIN-only). Left untouched otherwise.
            // A fast-exiting child (dead in milliseconds)
            // can already be gone when this write lands; the end() then EPIPEs,
            // and with no 'error' listener the rejection escapes and fails the
            // consumer even though the exec succeeded. The child's exit code is
            // the truth; a
            // stdin write racing child exit is expected noise, not a failure.
            if (stdin !== undefined && child.stdin) {
                child.stdin.on("error", () => { /* EPIPE-class race with exit — outcome is the exit code */ });
                child.stdin.end(stdin);
            }

            const killGroup = (sig: NodeJS.Signals | number): void => {
                if (child.pid === undefined) return;
                try { process.kill(-child.pid, sig); } catch { /* group already gone */ }
            };
            const isGroupAlive = (): boolean => {
                if (child.pid === undefined) return false;
                try {
                    process.kill(-child.pid, 0);
                    return true;
                } catch (cause) {
                    return errnoCode(cause) !== "ESRCH";
                }
            };
            const onStdout = (chunk: Buffer): void => write("stdout", chunk.toString("utf8"));
            const onStderr = (chunk: Buffer): void => write("stderr", chunk.toString("utf8"));
            const detachPipes = (): void => {
                for (const [channel, stream, listener] of [
                    ["stdout", child.stdout, onStdout],
                    ["stderr", child.stderr, onStderr],
                ] as const) {
                    if (!stream) continue;
                    stream.off("data", listener);
                    if (stream.readableLength > 0) {
                        const rest: unknown = stream.read();
                        if (Buffer.isBuffer(rest) && rest.length > 0) write(channel, rest.toString("utf8"));
                        else if (typeof rest === "string" && rest.length > 0) write(channel, rest);
                    }
                    stream.on("error", () => { /* detaching orphaned pipe read-FD */ });
                    stream.destroy();
                }
                if (child.stdin && !child.stdin.destroyed) {
                    child.stdin.on("error", () => { /* detaching stdin */ });
                    child.stdin.destroy();
                }
                child.unref();
            };
            const finish = (result: ExecResult, state: "closed" | "errored"): void => {
                if (settled) return;
                settled = true;
                if (killTimer !== undefined) clearTimeout(killTimer);
                if (exitWatchTimer !== undefined) clearTimeout(exitWatchTimer);
                if (abortDrainTimer !== undefined) clearTimeout(abortDrainTimer);
                signal.removeEventListener("abort", onAbort);
                setState("stdout", state);
                setState("stderr", state);
                resolve(result);
            };
            const settleOutcome = (code: number | null, terminatedBy: NodeJS.Signals | null): void => {
                if (signal.aborted) {
                    finish(Results.failure(
                        "executor:subprocess",
                        "cancelled",
                        499,
                        `Execution of '${runtime}' was cancelled.`,
                        { exitCode: code ?? -1 },
                        {
                            runtime,
                            stage: "execution",
                            retryable: false,
                        },
                    ), "errored");
                    return;
                }
                // {§executor-results} — an exit code is the command's answer, whatever its value.
                if (code !== null) { finish({ status: 200, exitCode: code }, "closed"); return; }
                finish(Results.failure(
                    "executor:subprocess",
                    "terminated-by-signal",
                    500,
                    `'${runtime}' was terminated by ${terminatedBy ?? "a signal"}.`,
                    { exitCode: -1 },
                    {
                        runtime,
                        stage: "execution",
                        ...(terminatedBy === null ? {} : { signal: terminatedBy }),
                        retryable: false,
                    },
                ), "errored");
            };
            const scheduleAbortSettle = (): void => {
                if (settled || abortDrainTimer !== undefined) return;
                abortDrainTimer = setTimeout(() => {
                    if (settled) return;
                    detachPipes();
                    settleOutcome(exitStatus?.code ?? null, exitStatus?.terminatedBy ?? null);
                }, pipeDrainMs);
            };
            const onAbort = (): void => {
                const reason = signal.reason;
                // A KILL signal delivers exactly that signal once, fire-and-forget.
                const override = overrideSignal(reason);
                if (override !== null) {
                    killGroup(override);
                    if (!isGroupAlive()) scheduleAbortSettle();
                    return;
                }
                // Default KILL is the polite ask — SIGHUP, once.
                killGroup("SIGHUP");
                if (!isGroupAlive()) {
                    scheduleAbortSettle();
                    return;
                }
                // Escalate to SIGKILL onto `-child.pid` after the consumer's grace and detach any
                // orphaned pipe FDs held outside `-child.pid` ({§executor-subprocess}).
                const graceMs = housekeepingGrace(reason);
                if (graceMs !== null) {
                    killTimer = setTimeout(() => {
                        killGroup("SIGKILL");
                        scheduleAbortSettle();
                    }, graceMs);
                }
            };

            signal.addEventListener("abort", onAbort, { once: true });
            child.stdout?.on("data", onStdout);
            child.stderr?.on("data", onStderr);

            child.on("error", (err) => {
                finish(Results.failure(
                    "executor:subprocess",
                    "spawn-failed",
                    500,
                    `Could not start '${runtime}': ${ErrorDetail.preview(err)}`,
                    { exitCode: -1 },
                    {
                        runtime,
                        stage: "spawn",
                        errorCode: errnoCode(err),
                        retryable: false,
                    },
                ), "errored");
            });

            // {§executor-subprocess}: when the direct child exits after spawning a detached session
            // (`setsid ... &`, daemonized servers) that keeps inherited stdout/stderr pipe FDs open,
            // wait until `-child.pid` has no remaining members (`ESRCH`) plus `pipeDrainMs` for pipe
            // buffers to flush, then detach the pipes without signalling processes outside `-child.pid`.
            child.on("exit", (code, terminatedBy) => {
                exitStatus = { code, terminatedBy };
                const watchOrphanedPipes = (): void => {
                    if (settled) return;
                    if (isGroupAlive()) {
                        exitWatchTimer = setTimeout(watchOrphanedPipes, pipeDrainMs);
                        return;
                    }
                    exitWatchTimer = setTimeout(() => {
                        if (settled) return;
                        detachPipes();
                        settleOutcome(code, terminatedBy);
                    }, pipeDrainMs);
                };
                watchOrphanedPipes();
            });

            child.on("close", (code, terminatedBy) => {
                settleOutcome(code, terminatedBy);
            });
        });
    }
}
