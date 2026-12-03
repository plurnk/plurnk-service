import { parsePath } from "@plurnk/plurnk-parser";
import { PathSyntax, errnoCode, isExecutionOp, isRecord } from "@plurnk/plurnk-contracts";
import { type ExecStatement, type FindStatement, type KillStatement } from "@plurnk/plurnk-contracts";
import type { ChannelState, ExecResult as ExecutorResult, Executor, Effect, RuntimeInvocationDecl } from "@plurnk/plurnk-execs";
import {
    InvalidOperationResultError,
    type ProposalApplyRequest,
    type SchemeHandler,
    type WebMaterializer,
} from "@plurnk/plurnk-schemes";
import FunctionalityManager from "../server/FunctionalityManager.ts";
import EffectPolicy from "./EffectPolicy.ts";
import type { SchemeManifest, PlurnkSchemeContext } from "../core/scheme-types.ts";
import EntryCrud from "./_entry-crud.ts";
import EntryFind from "./_entry-find.ts";
import type { EntryData, ReadEntryResult, WriteEntryResult, DeleteEntryResult } from "./_entry-crud.ts";
import type { FindResult } from "./_entry-find.ts";
import ChannelWrite, { type StreamCoordinate, type StreamEventNotify, type WakeSessionNotify } from "../core/ChannelWrite.ts";
import type { RehydratableQuestionRow } from "../core/ClientInteractions.ts";
import GracefulGateSuspendError from "../core/GracefulGateSuspendError.ts";
import LiveSubscription from "../core/LiveSubscription.ts";
import EnvFunctionality, { type EnvRecord } from "../server/EnvFunctionality.ts";
import ExecAbort from "./exec-abort.ts";
import { entryCoordinateOf, renderAddress } from "../core/plurnk-uri.ts";
import { readFile, stat, unlink } from "node:fs/promises";
import { extname, isAbsolute, resolve } from "node:path";
import { CoreSchemeAdapterBase } from "../core/CoreSchemeServices.ts";
import type ExecutorRegistry from "../core/ExecutorRegistry.ts";
import type { RegistryEntry } from "../core/ExecutorRegistry.ts";
import type { CoreSchemeCallContext } from "../core/CoreSchemeServices.ts";
import ErrorDetail from "../core/ErrorDetail.ts";
import Results, { type SchemeResult, type SchemeResultBase } from "../core/results.ts";
import ToolResources from "../core/ToolResources.ts";
import { setTimeout as delay } from "node:timers/promises";
import ExecScheduler, { readExecConcurrency } from "./ExecScheduler.ts";
import type HostPaths from "../core/HostPaths.ts";
import ExecScratch from "./ExecScratch.ts";
import { execRouteOf } from "./exec-runtime.ts";
import ExecEntrySink, { type WebFetch } from "./exec-entry-sink.ts";

type ExecResult = SchemeResultBase & { body?: string; attrs?: object };
// What an accepted execution proposal's application reports: started, queued, or the refusal.
type ApplyOutcome = SchemeResultBase & { outcome?: string; body?: string; result?: object };

interface ExecAttrs {
    runtime: string;        // "" (default shell), "sh", "js", "python3", etc.
    cwd: string | null;     // the working directory the command runs in: project root, or the shell's own cwd when the workspace has none ({§executor-contract})
    target: string | null;  // consumer-routed execution target; each executor owns its mapping ({§executor-contract})
    body: string;           // the invocation body
    env?: Readonly<Record<string, string>>; // per-invocation environment variables layered over the composed child env
    pathname: string;       // workspace output claim ({§execution-output-identity})
    coordinate?: StreamCoordinate;
    effect: Effect;         // one admission fact, preserved through apply and stream/hold bookkeeping
    resourceSource?: string; // complete authored non-file resource address, resolved through ordinary READ at apply time
}

// Executors are discovered + probed at boot into ExecutorRegistry and reach
// the scheme through ctx.executors ({§exec-target-routing}). Each runtime tag
// resolves to its sibling executor; the scheme itself stays runtime-agnostic.

// Extract the local arm of {§exec-target-routing}; non-file schemes are
// classified separately by resourceSourceOf.
const localPathFromTarget = (target: ExecStatement["target"]): string | null => {
    if (target === null) return null;
    if (target.kind === "local") return target.raw;
    if (target.kind === "url" && (target.scheme === null || target.scheme === "file")) {
        return target.pathname;
    }
    return null;
};

// A non-file scheme target is distinct from the local path handled above. The
// consumer resolves its content at apply time; executors stay scheme-blind
// ({§executor-role}).
const resourceSourceOf = (target: ExecStatement["target"]): string | null => {
    if (target === null || target.kind !== "url") return null;
    if (target.scheme === null || target.scheme === "file") return null;
    return target.raw;
};

export type { WebFetch } from "./exec-entry-sink.ts";
export type ExecEnvSink = (args: {
    readonly workspaceId: number;
    readonly sessionId: number;
    readonly text: string;
}) => Promise<SchemeResult | null>;

export default class Exec extends CoreSchemeAdapterBase implements Pick<SchemeHandler, "kill"> {
    static validateConfiguration(hostPaths?: HostPaths): void {
        readExecConcurrency();
        ExecScratch.directory(process.env, hostPaths);
    }

    // The record goes on the output the spawn produces ({§execution-output-identity}) — the log row
    // is the model's proposal and stays immutable. An output that is not there is a defect in the
    // provenance chain, never a spawn that quietly runs unrecorded.
    static async #recordEnv(db: PlurnkSchemeContext["db"], entryId: number, record: Record<string, EnvRecord>): Promise<void> {
        const { changes } = await db.execution_record_env.run({ entry_id: entryId, env: JSON.stringify(record) });
        if (changes !== 1) throw new Error(`spawn output entry ${entryId} is not there to record the environment on`);
    }

    // The slot contract, stated when a resource source cannot be read: the resource IS the program and the
    // body its arguments. The other reading of the invocation is not offered ({§diagnostic-observation}).
    static sourceRecovery(source: string, upstream: unknown): string {
        const contract = `The target \`${source}\` names the program resource; the body is its arguments.`;
        return typeof upstream === "string" && upstream.length > 0 ? `${contract} ${upstream}` : contract;
    }

    static manifest: SchemeManifest = {
        name: "exec",
        authority: "namespace",
        channels: { stdout: "text/stream", stderr: "text/stream", exit: "text/plain" },
        defaultChannel: "stdout",
        category: "data",
        writableBy: ["_plurnk"],
        volatile: false,
        modelVisible: true,
        folderScopes: true,
        documentation: "An execution invokes a registered executor (`server: \"plurnk\"`, `tool: \"<executor>\"`) or MCP service (`server: \"<server>\"`, `tool: \"<tool>\"`); its `arguments` follow that tool's invocation contract. Output streams into the workspace's `exec:///<executor>/<id>` entry on that tool's own channels (`exec:///<executor>/<id>#stdout`, `#stderr`, `#exit`). A host-effecting invocation proposes for review before it runs; a read-only or pure one runs ungated. While it runs, the packet's `## Open Work` streams list reports channel size and growth and `read` can inspect any range; when it finishes, one terminal `read` becomes visible automatically.",
    };

    // The web-fetch the entry sink calls on content:null ({§execution-output-identity}); default = the
    // registry's web materializer, injectable for tests. Materialization always goes through
    // the registry ({§scheme-operation-dispatch}): core names no extension package.
    readonly #fetchWeb: WebFetch;
    readonly #materializer: () => WebMaterializer;
    readonly #optionalMaterializer: (() => WebMaterializer | undefined) | undefined;
    #execution: { scheduler: ExecScheduler } | null = null;
    #scratch: ExecScratch | null = null;
    #envSink: ExecEnvSink | null = null;
    #retainWorkspace: ((workspaceId: number) => (() => void) | null) | null = null;
    constructor(
        fetchWeb: WebFetch | undefined,
        materializer: () => WebMaterializer,
        optionalMaterializer?: () => WebMaterializer | undefined,
    ) {
        super();
        this.#materializer = materializer;
        this.#optionalMaterializer = optionalMaterializer;
        this.#fetchWeb = fetchWeb ?? ((url, opts) => materializer().fetch(url, opts));
    }

    bindEnvSink(sink: ExecEnvSink): void {
        this.#envSink = sink;
    }

    bindWorkspaceResidency(retain: (workspaceId: number) => (() => void) | null): void {
        this.#retainWorkspace = retain;
    }

    // {§configuration-repair-path}: validate before admission, not while constructing the repair environment.
    #prepareExecution(): { scheduler: ExecScheduler } {
        return this.#execution ??= {
            scheduler: new ExecScheduler(),
        };
    }

    #sourceScratch(hostPaths?: HostPaths): ExecScratch {
        return this.#scratch ??= new ExecScratch(process.env, hostPaths);
    }

    #activeAborts = new Map<number, { workspaceId: number; sessionId: number; turnId: number; pathname: string; runtime: string; effect: Effect; isQuestion?: boolean; controller: AbortController; settled: boolean; backgrounded: boolean }>();
    #activeSpawns = new Map<number, Promise<SchemeResult>>();
    #questionStartups = new Set<Promise<void>>();
    #turnInlineSettled = new Map<string, number>();
    #loopWakeWaiters = new Map<number, Set<() => void>>();

    async awaitQuestionStartups(): Promise<void> {
        while (this.#questionStartups.size > 0) {
            await Promise.allSettled([...this.#questionStartups]);
        }
    }

    wakeTurnSettlement(loopId: number): void {
        const waiters = this.#loopWakeWaiters.get(loopId);
        if (waiters === undefined) return;
        this.#loopWakeWaiters.delete(loopId);
        for (const wake of waiters) wake();
    }

    wakeAllTurnSettlements(): void {
        for (const loopId of [...this.#loopWakeWaiters.keys()]) {
            this.wakeTurnSettlement(loopId);
        }
    }

    hasActiveNonQuestionSpawns(): boolean {
        for (const active of this.#activeAborts.values()) {
            if (!active.isQuestion) return true;
        }
        return false;
    }

    questionActiveSessionIds(): number[] {
        const ids = new Set<number>();
        for (const active of this.#activeAborts.values()) {
            if (active.isQuestion) ids.add(active.sessionId);
        }
        return [...ids];
    }

    async idle(): Promise<void> {
        await Promise.allSettled([...this.#activeSpawns.values()]);
    }

    // {§scheme-operation-dispatch} — idle is the streaming drain barrier.
    async close(): Promise<void> {
        await this.idle();
        this.#turnInlineSettled.clear();
    }

    // Whether the session has an in-flight spawn (a background exec). The daemon
    // reads this only for loop.cancel's cancelled=true/false answer — the
    // teardown itself rides the session's cancellation scope (the spawn's
    // ctx.signal), so even a spawn registering after the cancel self-aborts.
    hasActiveSpawns(sessionId: number): boolean {
        for (const { sessionId: r } of this.#activeAborts.values()) if (r === sessionId) return true;
        return false;
    }

    hasActiveTurnSpawns(sessionId: number, turnId: number): boolean {
        for (const active of this.#activeAborts.values()) {
            if (active.sessionId === sessionId && active.turnId === turnId) return true;
        }
        return false;
    }

    drainInlineSettled(sessionId: number, turnId: number): number {
        const key = `${sessionId}:${turnId}`;
        const count = this.#turnInlineSettled.get(key) ?? 0;
        this.#turnInlineSettled.delete(key);
        return count;
    }

    // {§session-causal-admission}, {§op-methods-op-dispatch} — wait on the newly
    // initiated spawns of this turn that have not yet spent their optimistic
    // window, ending immediately when they settle and never extending the
    // opportunity to earlier or already-settled streams.
    async settleTurnSpawns(
        sessionId: number,
        turnId: number,
        timeoutMs: number,
        signal?: AbortSignal,
        loopId?: number,
    ): Promise<boolean> {
        signal?.throwIfAborted();
        const pending = [...this.#activeAborts.entries()]
            .filter(([, active]) => active.sessionId === sessionId && active.turnId === turnId && !active.settled)
            .map(([subscriptionId, active]) => {
                active.settled = true;
                const spawn = this.#activeSpawns.get(subscriptionId);
                if (spawn === undefined) {
                    throw new Error(`Active execution subscription ${subscriptionId} has no spawn settlement promise.`);
                }
                return { subscriptionId, spawn };
            });
        if (pending.length === 0) return true;
        let wakeListener: (() => void) | undefined;
        try {
            if (timeoutMs === 0) return false;
            const messageWake = loopId === undefined
                ? null
                : new Promise<false>((done) => {
                      wakeListener = () => done(false);
                      let set = this.#loopWakeWaiters.get(loopId);
                      if (set === undefined) {
                          set = new Set();
                          this.#loopWakeWaiters.set(loopId, set);
                      }
                      set.add(wakeListener);
                  });
            return await Promise.race([
                Promise.allSettled(pending.map(({ spawn }) => spawn)).then(() => true),
                delay(timeoutMs, false, { signal, ref: false }),
                ...(messageWake === null ? [] : [messageWake]),
            ]);
        } finally {
            for (const { subscriptionId } of pending) {
                const active = this.#activeAborts.get(subscriptionId);
                if (active !== undefined) active.backgrounded = true;
            }
            if (loopId !== undefined && wakeListener !== undefined) {
                const set = this.#loopWakeWaiters.get(loopId);
                set?.delete(wakeListener);
                if (set?.size === 0) this.#loopWakeWaiters.delete(loopId);
            }
        }
    }

    // {§exec-stream} — match active spawns against the
    // operator's runtime or runtime:effect hold selectors.
    hasActiveHoldSpawns(sessionId: number, holdSet: ReadonlySet<string>): boolean {
        for (const { sessionId: r, runtime, effect } of this.#activeAborts.values()) if (r === sessionId && (holdSet.has(runtime) || holdSet.has(`${runtime}:${effect}`))) return true;
        return false;
    }

    // {§exec-target-routing} — an execution id written under another runtime (`exec:///sh/5e8ea474` or
    // `python3:///5e8ea474` for `exec:///python3/5e8ea474`) or with a `/` channel suffix (`exec:///sh/5e8ea474/stdout`)
    // names the address it holds (#1005, #1541).
    static async nearMiss(core: { readonly db: Parameters<typeof ChannelWrite.execAddressesAt>[0]; readonly workspaceId: number }, pathname: string): Promise<string | undefined> {
        return EntryCrud.execNearMiss(core, pathname);
    }

    // {§stream-control} — active KILL routes through the live controller;
    // terminal and missing outcomes resolve from the durable subscription.
    async kill(statement: KillStatement, ctx: CoreSchemeCallContext): Promise<SchemeResultBase> {
        if (statement.target?.kind !== "url") throw new InvalidOperationResultError("Execution KILL requires a runtime URL.");
        const { scheme } = statement.target;
        const { pathname } = entryCoordinateOf(statement.target, "namespace");
        const core = this.coreContext(ctx);
        if (scheme === Exec.manifest.name) {
            for (const [subscriptionId, entry] of this.#activeAborts) {
                if (entry.workspaceId === core.workspaceId && entry.pathname === pathname) {
                    if (core.writer === "model") this.liveSubscriptions().asked(subscriptionId, core.sessionId);
                    entry.controller.abort(ExecAbort.killReason(null));
                    if (!await this.liveSubscriptions().cancel(subscriptionId)) {
                        throw new Error(`Active execution subscription ${subscriptionId} has no cancellation owner.`);
                    }
                    return { status: 200 };
                }
            }
        }
        const terminal = scheme === Exec.manifest.name
            ? await ChannelWrite.execTerminalStatus(core.db, {
                workspaceId: core.workspaceId,
                scheme: Exec.manifest.name,
                authority: "",
                pathname,
            })
            : null;
        const target = renderAddress({ scheme, authority: "", pathname });
        if (terminal === null) {
            const recovery = await Exec.nearMiss(core, pathname);
            return Results.failure(
                "scheme:exec",
                "stream-not-found",
                404,
                `No stream exists at ${target}.`,
                {},
                { target, ...(recovery === undefined ? {} : { recovery }) },
            );
        }
        // {§stream-control} — an already-terminated stream is a 204 mutation no-op naming its terminal status.
        return { status: 204, terminalStatus: terminal, detail: `Stream ${target} already terminated (status ${terminal}); nothing changed.` };
    }

    // Execution handler — the model-facing entry point per plurnk.md.
    // Named executable expressions lower to runtime-owned invocation buckets.
    //
    // Proposes (status=202) with attrs={runtime, cwd, body, pathname}.
    // applyResolution spawns the subprocess; output streams into the
    // exec:///<runtime>/<id> entry's stdout/stderr channels ({§exec}).
    // The model READs that entry on a subsequent turn.
    //
    // Admission runs in the order its refusals are owed — the executor, its tool, the invocation's shape,
    // the target's routing, the service's reserved metadata, the executor's preparation, a script
    // target's existence — and each step returns either the refusal or what the next step needs.
    async exec(statement: ExecStatement, ctx: CoreSchemeCallContext): Promise<ExecResult> {
        const core = this.coreContext(ctx);
        const body = statement.body ?? "";
        const { executors } = core;
        if (executors === undefined) throw new Error("exec dispatched without an executor registry");
        // {§op-shapes}: the expression names the executor; the path is its program.
        const route = execRouteOf(statement);
        const runtime = route.runtime;
        const resolved = Exec.#admitRuntime(executors, core.workspaceId, runtime);
        if ("status" in resolved) return resolved;

        this.#prepareExecution();

        const invocation = Exec.#admitTool(executors, core.workspaceId, resolved, runtime, route.target === null ? null : route.target.raw);
        if ("status" in invocation) return invocation;
        const hasBody = body.length > 0;
        const execTarget = route.target;
        const hasTarget = execTarget !== null;
        const shape = Exec.#checkInvocationShape(invocation, runtime, execTarget?.raw, hasBody, hasTarget);
        if (shape !== null) return shape;

        const routed = await this.#routeTarget(core, { runtime, invocation, execTarget, hasBody });
        if ("status" in routed) return routed;
        const { defaultCwd, resourceSource } = routed;
        let { target } = routed;
        let cwd: string | null = typeof statement.cwd === "string" && statement.cwd.length > 0
            ? (isAbsolute(statement.cwd) ? statement.cwd : resolve(defaultCwd, statement.cwd))
            : defaultCwd;

        // {§exec}: the scope slot is text coordinates, and an execution has none.
        if (statement.lineMarker !== null) return Exec.#refuse(runtime, "scope-unsupported", "An execution takes no scope.", undefined);
        const statementEnv = statement.env !== undefined && Object.keys(statement.env).length > 0
            ? statement.env
            : undefined;
        // {§executor-contract} Options belong to the invoked executor for every source kind.
        const prepared = await Exec.#prepareInvocation(resolved.executor, {
            runtime,
            body,
            target: resourceSource ?? target,
            cwd,
            ...(statementEnv === undefined ? {} : { env: statementEnv }),
        });
        if ("status" in prepared) return prepared;
        ({ cwd } = prepared);
        // A `script` target must be an existing file; other kinds pass through as declared.
        if (target !== null && invocation.target?.kind === "script") {
            const inspected = await Exec.#inspectScriptTarget(core, { runtime, target, cwd, defaultCwd, hasBody });
            if ("status" in inspected) return inspected;
            ({ target, cwd } = inspected);
        }
        if (!hasBody && target === null && resourceSource === null) {
            return Exec.#refuse(
                runtime,
                "input-required",
                `Executable tool '${runtime}' has no executable body or realized target.`,
                `Provide a ${invocation.body.role} body or a non-directory target.`,
            );
        }

        // One logical target derives one effect fact before policy consumes it.
        // A non-file resource keeps its exact authored address until materialization.
        const effectTarget = resourceSource ?? target;
        const effect = resolved.executor instanceof FunctionalityManager
            ? resolved.executor.effectForInvocation(effectTarget, body, core.workspaceId)
            : resolved.executor.effect(effectTarget);
        // cwd is the workspace project_root unless target routing selected a
        // directory override. {§exec-target-routing}, {§executor-contract}
        // The log writer claims the workspace output address before proposal application.
        const attrs: ExecAttrs = {
            runtime, cwd, body, target, pathname: "", effect,
            ...(statementEnv === undefined ? {} : { env: statementEnv }),
            ...(resourceSource !== null ? { resourceSource } : {}),
        };
        const previewInput = body !== "" ? body : execTarget?.raw ?? "";
        const preview = runtime !== "" ? `[${runtime}] ${previewInput}` : `$ ${previewInput}`;
        return { status: 202, body: preview, attrs };  // host runtime proposes with 202 — {§exec-stream}
    }

    // {§operation-results} A refusal of the expression as written: 400, the runtime named, and the working form when there is one.
    static #refuse(
        runtime: string,
        code: string,
        detail: string,
        recovery: string | undefined,
        extensions: Readonly<Record<string, unknown>> = {},
    ): ExecResult {
        return Results.failure(
            "scheme:exec",
            code,
            400,
            detail,
            {},
            { runtime, ...(recovery === undefined ? {} : { recovery }), retryable: false, ...extensions },
        );
    }

    // The executor the expression names, or the refusal: unregistered, unavailable, or unconfigured.
    static #admitRuntime(executors: ExecutorRegistry, workspaceId: number, runtime: string): RegistryEntry | ExecResult {
        // {§exec-target-routing} — a non-empty tag selects exactly one registered executable
        // tool. Unknown tags are not reinterpreted as shell command words: that would make the
        // executed command differ from the authored body.
        const resolved = executors.entry(runtime, workspaceId);
        if (resolved === undefined) {
            return Results.failure(
                "scheme:exec",
                "executor-not-registered",
                400,
                `No executor or MCP service named \`${runtime}\` is registered for this session.`,
                {},
                {
                    requestedRuntime: runtime,
                    executors: executors.availableRuntimes(workspaceId),
                    retryable: false,
                },
            );
        }
        if (!resolved.available) {
            if (resolved.configurationError !== undefined) return Results.configurationFailure(resolved.configurationError);
            const why = resolved.detail === undefined ? "" : `: ${ErrorDetail.preview(resolved.detail)}`;
            return Results.failure(
                "scheme:exec",
                "runtime-unavailable",
                501,
                `Executable tool '${runtime}' is unavailable${why}.`,
                {},
                {
                    requestedRuntime: runtime,
                    retryable: false,
                },
            );
        }
        return resolved;
    }

    // The invocation contract the expression runs under: a family runtime's registered tool, named exactly, or
    // the executor's own declaration.
    static #admitTool(executors: ExecutorRegistry, workspaceId: number, resolved: RegistryEntry, runtime: string, exactTarget: string | null): RuntimeInvocationDecl | ExecResult {
        const registry = executors.toolRegistry(runtime, workspaceId);
        const registeredTool = registry?.tools.find((tool) => tool.target === exactTarget);
        if (registry !== null && registeredTool === undefined) {
            const availableTargets = registry.tools.map((tool) => tool.target);
            // {§executor-discovery} No target: every enabled target's expression. An unknown one: the document listing them.
            const recovery = availableTargets.length === 0 ? {}
                : exactTarget === null ? { recovery: registry.tools.map((tool) => ToolResources.expression(runtime, tool.invocation, tool.target)).join("\n\n") }
                    : { recovery: `Select a target from ${ToolResources.schemeOf(resolved.resourcesPath)}://${ToolResources.documentPath(runtime, resolved.resourcesPath)}.` };
            return Results.failure(
                "scheme:exec",
                exactTarget === null ? "target-required" : "target-not-registered",
                exactTarget === null ? 400 : 404,
                exactTarget === null
                    ? `Runtime '${runtime}' requires one registered tool target.`
                    : `Runtime '${runtime}' has no registered target '${exactTarget}'.`,
                {},
                {
                    runtime,
                    availableTargetCount: availableTargets.length,
                    ...recovery,
                    retryable: false,
                },
            );
        }
        return registeredTool?.invocation ?? resolved.invocation;
    }

    // The expression's body and target against the invocation's declaration, refused by name. {§executor-discovery} An
    // absent input is answered with the invocation's own expression.
    static #checkInvocationShape(invocation: RuntimeInvocationDecl, runtime: string, exactTarget: string | undefined, hasBody: boolean, hasTarget: boolean): ExecResult | null {
        const workingExpression = (): string => ToolResources.expression(runtime, invocation, exactTarget);
        if (invocation.body.required && !hasBody) {
            return Exec.#refuse(
                runtime,
                "body-required",
                `Executable tool '${runtime}' requires a ${invocation.body.role} body.`,
                workingExpression(),
            );
        }
        if (invocation.target === undefined && hasTarget) {
            return Exec.#refuse(
                runtime,
                "target-not-supported",
                `Executable tool '${runtime}' does not accept a target.`,
                `Remove the target and provide the ${invocation.body.role} in the body.`,
            );
        }
        if (invocation.target?.required === true && !hasTarget) {
            return Exec.#refuse(
                runtime,
                "target-required",
                `Executable tool '${runtime}' requires a ${invocation.target.role} target.`,
                workingExpression(),
            );
        }
        if (!hasBody && !hasTarget) {
            return Exec.#refuse(
                runtime,
                "input-required",
                `Executable tool '${runtime}' requires a body or target.`,
                workingExpression(),
            );
        }
        if (invocation.exclusive === true && hasBody && hasTarget) {
            return Exec.#refuse(
                runtime,
                "input-conflict",
                `Executable tool '${runtime}' accepts its ${invocation.body.role} body and ${invocation.target?.role ?? "target"} target only as alternatives.`,
                "Provide either the body or target, not both.",
            );
        }
        return null;
    }

    // {§exec-target-routing} The working directory the run can always name, and the target as the executor
    // will receive it: a literal, a local path, or a non-file resource realized at apply time.
    async #routeTarget(core: PlurnkSchemeContext, args: {
        runtime: string; invocation: RuntimeInvocationDecl; execTarget: ExecStatement["target"]; hasBody: boolean;
    }): Promise<{ defaultCwd: string; target: string | null; resourceSource: string | null } | ExecResult> {
        const { runtime, invocation, execTarget, hasBody } = args;
        const workspaceRow = await core.db.envelope_get_workspace.get<{ project_root: string | null }>({ id: core.workspaceId });
        const projectRoot = workspaceRow?.project_root ?? null;
        // The working directory is always concrete — the project root, or the shell's own
        // cwd when the workspace has none — so every receipt can name it ({§exec-target-routing}).
        const defaultCwd = projectRoot ?? process.cwd();
        let target: string | null = null;
        let resourceSource: string | null = null;
        const targetDecl = invocation.target;
        if (execTarget !== null && targetDecl !== undefined) {
            if (targetDecl.kind === "literal") {
                target = execTarget.raw;
            } else {
                const localTarget = localPathFromTarget(execTarget);
                if (localTarget !== null) {
                    target = localTarget;
                } else if (targetDecl.kind === "resource" || targetDecl.kind === "script") {
                    resourceSource = resourceSourceOf(execTarget);
                    if (resourceSource === null) {
                        throw new Error(`'${runtime}' resource target could not be classified`);
                    }
                } else {
                    return Exec.#refuse(
                        runtime,
                        "target-kind-invalid",
                        `Executable tool '${runtime}' accepts only a local or file:// ${targetDecl.role} target.`,
                        `Use a local or file:// ${targetDecl.role} target.`,
                        { target: execTarget.raw, targetKind: targetDecl.kind },
                    );
                }
            }
        }

        // {§exec-target-routing} — a non-stream label target under `exec:///<runtime>/<label>` or
        // `<runtime>:///<label>` is the writer's name for the run, not a program: with a body present,
        // the body runs as if targetless. Never taught.
        if (
            resourceSource !== null
            && hasBody
            && execTarget?.kind === "url"
            && (
                (execTarget.scheme === runtime && !/^\/[0-9a-f]{8}(?:[/#]|$)/u.test(execTarget.pathname ?? ""))
                || (
                    execTarget.scheme === Exec.manifest.name
                    && (execTarget.pathname ?? "").startsWith(`/${runtime}/`)
                    && !new RegExp(`^/${RegExp.escape(runtime)}/[0-9a-f]{8}(?:[/#]|$)`, "u").test(execTarget.pathname ?? "")
                )
            )
        ) {
            resourceSource = null;
        }

        // {§exec-target-routing} — the generated reference under plurnk:/// or mcp:/// describes a
        // runtime; it is never a program. Realizing it as a temporary script fails where the runtime
        // cannot see the host's temporary directory, and runs markdown where it can.
        if (resourceSource !== null && execTarget?.kind === "url"
            && (execTarget.scheme === "plurnk" || execTarget.scheme === "mcp")) {
            return Exec.#refuse(
                runtime,
                "target-is-documentation",
                `\`${execTarget.raw}\` is reference documentation the harness generated, not a program; ${runtime} cannot run it.`,
                undefined,
                { target: execTarget.raw },
            );
        }

        // {§exec-target-routing} — a standalone source is realized under the scratch directory,
        // where its executor must be able to read it; a directory the daemon cannot create or
        // write refuses here, never mid-run.
        if (resourceSource !== null && execTarget !== null) {
            const scratch = this.#sourceScratch(core.hostPaths);
            const unavailable = await scratch.unavailable();
            if (unavailable !== null) {
                return Exec.#refuse(
                    runtime,
                    "scratch-unavailable",
                    `The execution scratch directory \`${scratch.directory}\` named by ${ExecScratch.KNOB} cannot be created or written (${unavailable}), so the ${runtime} source \`${execTarget.raw}\` cannot be realized.`,
                    `The operator points ${ExecScratch.KNOB} at a writable absolute directory the ${runtime} executor can also read; meanwhile, target a program file the executor can reach, or pass inline source via \`mcp({ server: "plurnk", tool: "${runtime}", aside: "...", arguments: { text: "..." } })\`.`,
                    { target: execTarget.raw, scratch: scratch.directory, configuration: ExecScratch.KNOB },
                );
            }
        }
        return { defaultCwd, target, resourceSource };
    }

    // {§executor-contract} The executor's preparation of its own options: the working directory it chose.
    static async #prepareInvocation(executor: Executor, args: {
        runtime: string; body: string; target: string | null; cwd: string | null; env?: Readonly<Record<string, string>>;
    }): Promise<{ cwd: string | null } | ExecResult> {
        const { runtime, body, target, cwd, env } = args;
        if (executor.prepare !== undefined) {
            const prepared = Results.assert(await executor.prepare({
                runtime,
                body,
                target,
                cwd,
                ...(env === undefined ? {} : { env }),
            }));
            if (prepared.status >= 400) return prepared;
            if (prepared.status !== 200 || (prepared.cwd !== null && (typeof prepared.cwd !== "string" || !isAbsolute(prepared.cwd)))) {
                throw new InvalidOperationResultError(`Executable tool '${runtime}' returned invalid invocation preparation.`);
            }
            return { cwd: prepared.cwd };
        }
        return { cwd };
    }

    // A script target as it exists: a file runs, a directory with a body is where the body runs
    // ({§exec-target-routing}), and a missing one is refused as what it is ({§diagnostic-observation}).
    static async #inspectScriptTarget(core: PlurnkSchemeContext, args: {
        runtime: string; target: string; cwd: string | null; defaultCwd: string; hasBody: boolean;
    }): Promise<{ target: string | null; cwd: string | null } | ExecResult> {
        const { runtime, defaultCwd, hasBody } = args;
        let { cwd } = args;
        let target: string | null = args.target;
        const inspected = isAbsolute(target) ? target : resolve(cwd ?? process.cwd(), target);
        let kind: "file" | "directory" | "missing" = "missing";
        if (!/[\r\n\0]/u.test(target)) {
            try {
                kind = (await stat(inspected)).isDirectory() ? "directory" : "file";
            } catch (cause) {
                const code = errnoCode(cause);
                if (code !== "ENOENT" && code !== "ENAMETOOLONG") {
                    console.error(`Execution target classification failed for '${inspected}':`, cause);
                    return Results.failure(
                        "scheme:exec",
                        "target-classification-failed",
                        500,
                        `${runtime} target '${target}' could not be inspected: ${ErrorDetail.preview(cause)}`,
                        {},
                        { target, stage: "target-classification" },
                    );
                }
            }
        }
        // {§exec-target-routing} — a directory with a body is where the inline program runs; without
        // a body it is refused as not a program.
        if (kind === "directory" && hasBody && cwd === defaultCwd) {
            cwd = inspected;
            target = null;
        } else if (kind === "directory") {
            return Exec.#refuse(
                runtime,
                "target-not-a-program",
                `${runtime} target '${target}' is a directory, not a program.`,
                undefined,
                { target },
            );
        }
        if (kind === "missing") {
            // The target is not a script here, but it may be a registered tool of another executor or an
            // executor itself: that is what exists, said as found (#388, {§diagnostic-observation}).
            const executors = core.executors;
            const ownerRuntimes = executors === undefined
                ? []
                : executors.availableRuntimes(core.workspaceId)
                    .filter((tag) => executors.toolRegistry(tag, core.workspaceId)?.tools.some((tool) => tool.target === target) === true);
            const runtimeTarget = executors !== undefined && target !== null && target !== runtime
                && executors.availableRuntimes(core.workspaceId).includes(target);
            const recovery = ownerRuntimes.length > 0
                ? `The tool \`${target}\` is registered under executor \`${ownerRuntimes[0]}\`.`
                : runtimeTarget
                    ? `\`${target}\` is its own executor.`
                    : "The target must name an existing program resource.";
            return Exec.#refuse(
                runtime,
                "target-not-found",
                `The ${runtime} program does not resolve as a script or a registered tool for this executor.`,
                recovery,
                { target, ...(ownerRuntimes.length === 0 ? {} : { toolRuntimes: ownerRuntimes }) },
            );
        }
        return { target, cwd };
    }

    async applyResolution(
        args: ProposalApplyRequest,
        ctx: CoreSchemeCallContext,
    ): Promise<ApplyOutcome> {
        const core = this.coreContext(ctx);
        const execution = this.#prepareExecution();
        const attrs = args.attrs as Partial<ExecAttrs>;
        const body = typeof attrs.body === "string" ? attrs.body : "";
        const pathname = attrs.pathname;
        const runtime = (typeof attrs.runtime === "string" && attrs.runtime !== "") ? attrs.runtime : "sh";
        const cwd = (typeof attrs.cwd === "string" && attrs.cwd.length > 0) ? attrs.cwd : null;
        let target = (typeof attrs.target === "string" && attrs.target.length > 0) ? attrs.target : null;
        const statementEnv = isRecord(attrs.env)
            ? Object.fromEntries(Object.entries(attrs.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
            : undefined;
        const effect = attrs.effect;
        if (typeof pathname !== "string" || pathname.length === 0) {
            throw new InvalidOperationResultError("The accepted execution proposal is missing its stream pathname.");
        }
        if (!EffectPolicy.isEffect(effect)) {
            throw new InvalidOperationResultError("The accepted execution proposal is missing its canonical effect fact.");
        }
        if (!isExecutionOp(runtime)) {
            throw new InvalidOperationResultError(`The accepted execution proposal names runtime '${runtime}', which is not a runtime tag.`);
        }

        // {§exec-target-routing} Admission precedes source realization. Native
        // files retain their environment; only standalone sources need a copy.
        let tempPath: string | null = null;
        if (attrs.resourceSource !== undefined) {
            const realized = await this.#realizeSource(attrs.resourceSource, runtime, core);
            if ("status" in realized) return realized;
            ({ target, tempPath } = realized);
        }
        if (body.length === 0 && target === null) {
            throw new InvalidOperationResultError("The accepted execution proposal has neither a body nor a realized target.");
        }

        const isQuestion = runtime === "plurnk" && target === "question";
        const stream = await Exec.#openStreamEntry(core, runtime, pathname, isQuestion);
        if ("status" in stream) return stream;
        const { resolved, entryId } = stream;
        const { subscriptionId, controller, lifecycle } = await this.#bindSpawnLifecycle({
            core, attrs, resolved, runtime, body, target, pathname, entryId, effect,
        });

        const questionStartup = isQuestion ? Promise.withResolvers<void>() : null;
        if (questionStartup !== null) {
            this.#questionStartups.add(questionStartup.promise);
        }
        const releaseQuestionStartup = (): void => {
            if (questionStartup !== null) {
                this.#questionStartups.delete(questionStartup.promise);
                questionStartup.resolve();
            }
        };

        const run = async () => {
            try {
                return await this.#runExecutor({
                    executor: resolved.executor,
                    runtime, body, cwd, target, statementEnv, ctx: core, pathname, coordinate: attrs.coordinate,
                    entryId, lifecycle, signal: controller.signal, tempPath,
                    onInteractionEntered: releaseQuestionStartup,
                });
            } finally {
                releaseQuestionStartup();
            }
        };

        // {§functionality-model-projection} Configuration is an ordered core operation,
        // not a background job competing for an external-execution slot.
        if (resolved.executor instanceof FunctionalityManager && target !== "question") {
            const tail = run();
            this.#activeSpawns.set(subscriptionId, tail);
            return await tail;
        }

        const releaseWorkspace = this.#retainWorkspace?.(core.workspaceId) ?? null;
        const admission = execution.scheduler.admit(core.workspaceId, controller.signal);
        const tail = (async () => {
            try {
                const release = await admission.ready;
                try { return await run(); }
                finally { release(); }
            } finally {
                releaseWorkspace?.();
            }
        })();

        // External executions background + stream ({§exec-stream}): the output
        // surfaces as the environment-observation injector's terminal delta (nothing while it runs,
        // one visible READ when it finishes). Pure/read commands still auto-accept
        // from the preserved effect fact; they resolve a turn later, uniformly
        // with host streams.
        this.#activeSpawns.set(subscriptionId, tail);
        void tail.catch((cause: unknown) => { console.error(`Execution '${runtime}' failed to settle:`, cause); });
        return admission.queued
            ? {
                status: 202,
                outcome: "queued",
                result: {
                    executionsAhead: admission.executionsAhead,
                    concurrency: admission.concurrency,
                },
            }
            : { status: 200, outcome: "started" };
    }

    // {§exec-target-routing} A standalone source read through its own scheme and realized where the executor can
    // run it: a native file is its own path; anything else is written once under the scratch directory
    // ({§exec-target-routing}). A failed read stays the owning READ's failure.
    async #realizeSource(resourceSource: string, runtime: string, core: PlurnkSchemeContext): Promise<{ target: string; tempPath: string | null } | ApplyOutcome> {
        const sourceTarget = parsePath(resourceSource);
        if (sourceTarget?.kind !== "url" || sourceTarget.scheme === null || sourceTarget.scheme === "file") {
            throw new InvalidOperationResultError("The accepted execution proposal has an invalid scheme source address.");
        }
        const source = await this.readExecSource({
            op: "read",
            aside: null,
            target: sourceTarget,
            headers: null,
            lineMarker: { marks: [1, -1] },
            matcher: null,
            body: null,
            position: { line: 0, column: 0 },
        }, core);
        const read = source.result;
        if (read.status >= 400) {
            // {§exec-target-routing} — the failure stays the owning READ's (#163); the execution
            // contract rides its recovery, because a stream address in the target slot is
            // almost always a command that belonged beneath a targetless heading (#425 F4).
            const problem = read.problem === undefined ? undefined : {
                ...read.problem,
                recovery: Exec.sourceRecovery(resourceSource, read.problem.recovery),
            };
            return Results.assert({ ...read, outcome: "scheme_source_read_failed", ...(problem === undefined ? {} : { problem }) });
        }
        const { content } = read;
        if (typeof content !== "string") {
            return Results.failure(
                "scheme:exec",
                "source-content-unavailable",
                422,
                `Scheme '${sourceTarget.scheme}' did not supply content for the ${runtime} source.`,
                { outcome: "scheme_source_content_unavailable" },
                {
                    scheme: sourceTarget.scheme,
                    sourceStatus: read.status,
                    retryable: false,
                },
            );
        }
        if (source.nativePath !== null) return { target: source.nativePath, tempPath: null };
        const tempPath = await this.#sourceScratch(core.hostPaths).stage(extname(sourceTarget.pathname), content); // {§exec-target-routing}
        return { target: tempPath, tempPath };
    }

    // Resolve the runtime's executor from the boot registry, then seed the stream entry's channels from its
    // declared topology ({§executor-contract}): each executor declares its own shape (subprocess → stdout/stderr;
    // search → results; etc.).
    static async #openStreamEntry(
        core: PlurnkSchemeContext,
        runtime: string,
        pathname: string,
        isQuestion = false,
    ): Promise<{ resolved: RegistryEntry; entryId: number } | ApplyOutcome> {
        if (core.executors === undefined) {
            throw new InvalidOperationResultError("An accepted execution proposal has no executor registry.");
        }
        const resolved = core.executors.entry(runtime, core.workspaceId);
        if (resolved === undefined || !resolved.available) {
            throw new InvalidOperationResultError(`The '${runtime}' executor disappeared after its proposal.`);
        }
        // {§executor-results}, {§exec-stream}, #107: the admitted
        // effect fact rides the hold predicate unchanged through application.
        const seedChannels: EntryData["channels"] = {};
        for (const [name, decl] of Object.entries(resolved.executor.channels)) {
            seedChannels[name] = {
                content: "",
                mimetype: decl.mimetype,
                state: decl.defaultState ?? "active",
            };
        }
        const seed: EntryData = {
            channels: seedChannels,
            ...(isQuestion ? { attributes: { question: 1 } } : {}),
        };
        // {§exec} — all execution stream entries live under `exec:///<runtime>/<id>`.
        const { entryId } = await EntryCrud.writeEntry({ authority: "", pathname }, seed, core, Exec.manifest.name, {
            defaultChannel: resolved.executor.defaultChannel, output: true,
        });
        if (entryId === null) {
            return Results.failure("scheme:exec", "stream-entry-write-failed", 500, `The ${runtime} stream entry could not be created.`, {
                outcome: "entry_write_failed",
            }, {
                runtime,
                stage: "stream-creation",
                retryable: false,
            });
        }
        return { resolved, entryId };
    }

    // The spawn's live subscription and cancellation scope: the stream subscription opened, the controller bound
    // to the loop's teardown ({§exec-stream}), the abort registry entry, and
    // the LiveSubscription whose release unbinds them all.
    async #bindSpawnLifecycle(args: {
        core: PlurnkSchemeContext;
        attrs: Partial<ExecAttrs>;
        resolved: RegistryEntry;
        runtime: string;
        body: string;
        target: string | null;
        pathname: string;
        entryId: number;
        effect: Effect;
    }): Promise<{ subscriptionId: number; controller: AbortController; lifecycle: LiveSubscription }> {
        const { core, attrs, resolved, runtime, body, target, pathname, entryId, effect } = args;
        const subscriptionId = await ChannelWrite.openSubscription(core.db, {
            sessionId: core.sessionId, entryId, scheme: Exec.manifest.name,
            handle: runtime !== "" ? `${runtime}: ${body !== "" ? body : target ?? ""}` : body,
            publishedChannel: resolved.executor.publishedChannel,
            source: attrs.coordinate === undefined ? undefined
                : `log:///${attrs.coordinate.loop_seq}/${attrs.coordinate.turn_seq}/${attrs.coordinate.sequence}/${runtime}`,
        });

        const controller = new AbortController();
        let detachParent = (): void => {};
        if (core.signal !== undefined) {
            const parent = core.signal;
            // {§session-causal-admission}
            // The spawn's kill binds to its loop's cancellation epoch (ctx.signal —
            // captured here, stable for the loop). The parent only aborts on FORCEFUL loop
            // teardown — a 202-graceful loop lets its spawns outlive, never firing this — so
            // the reason is always the bounded housekeeping reap. Attach the listener FIRST,
            // then re-check `aborted`: a listener added to an already-aborted signal never
            // fires, so a check-then-attach order LOSES an abort that lands in the gap (R1's
            // TOCTOU leak). Attach-then-check closes it; controller.abort is idempotent, so a
            // doubled fire is harmless. {§exec-stream}
            const onParentAbort = (): void => controller.abort(ExecAbort.teardownReason());
            parent.addEventListener("abort", onParentAbort, { once: true });
            detachParent = (): void => parent.removeEventListener("abort", onParentAbort);
            if (parent.aborted) controller.abort(ExecAbort.teardownReason());
        }
        this.#activeAborts.set(subscriptionId, {
            workspaceId: core.workspaceId,
            sessionId: core.sessionId,
            turnId: core.turnId,
            pathname,
            runtime,
            effect,
            isQuestion: runtime === "plurnk" && target === "question",
            controller,
            settled: false,
            backgrounded: false,
        });
        const lifecycle = new LiveSubscription({
            db: core.db, registry: this.liveSubscriptions(),
            identity: {
                workspaceId: core.workspaceId, sessionId: core.sessionId, entryId,
                target: `${Exec.manifest.name}://${pathname}`, subscriptionId, scheme: Exec.manifest.name, ...attrs.coordinate,
            },
            handle: { cancel: () => controller.abort(ExecAbort.teardownReason()) },
            reaperLoopId: core.signal !== undefined ? core.loopId : null,
            release: () => {
                detachParent();
                const active = this.#activeAborts.get(subscriptionId);
                if (active !== undefined && !active.backgrounded && core.signal?.aborted !== true) {
                    const key = `${active.sessionId}:${active.turnId}`;
                    this.#turnInlineSettled.set(key, (this.#turnInlineSettled.get(key) ?? 0) + 1);
                }
                this.#activeAborts.delete(subscriptionId);
                this.#activeSpawns.delete(subscriptionId);
                this.invalidateStorageFs();
            },
            notify: core.streamEventNotify, wake: core.wakeSessionNotify,
        });
        return { subscriptionId, controller, lifecycle };
    }

    // Bridge the executor's sink-style contract (write/setState/emit)
    // onto plurnk-service's storage primitives (appendToChannel,
    // setChannelState, ctx.pushNotice). Under {§executor-results},
    // executor Notices flow through the same engine path as
    // grammar parse advisories: emit, buffer, next packet, and live notify.
    //
    // write() and setState() callbacks must run in emission order:
    // appendToChannel reads channel state AFTER the append commits, so
    // a setState("closed") that races a prior write() can flip the
    // notify's reported state to "closed" before the chunk event fires
    // as "active." Chain through a single promise queue to serialize.
    // {§exec-target-routing} — a bare shell command whose program is really the name of a tool
    // of an enabled runtime (`brave_web_search {…}` under the default shell) ends with the shell's
    // exit 127. The receipt states that fact at the failure site, with the tool's own document,
    // so the model recovers in one turn instead of by rereading docs.
    #namedToolFallThrough(result: SchemeResult, runtime: string, body: string, ctx: PlurnkSchemeContext): SchemeResult {
        const core = this.coreContext(ctx);
        const executors = core.executors;
        if (executors === undefined) return result;
        const program = body.trim().split(/\s+/u, 1)[0] ?? "";
        if (program.length === 0) return result;
        const owners = executors.availableRuntimes(core.workspaceId)
            .filter((tag) => tag !== runtime
                && executors.toolRegistry(tag, core.workspaceId)?.tools.some((tool) => tool.target === program) === true);
        if (owners.length === 0) return result;
        const owner = owners[0];
        // The tool's own document, where its family publishes it ({§tools-resource-materialization}).
        const scheme = ToolResources.schemeOf(executors.entry(owner, core.workspaceId)?.resourcesPath);
        const contract = `${scheme}:///${owner}/${ToolResources.targetSegment(program)}.json`;
        return Results.failure(
            "scheme:exec",
            "program-is-a-tool",
            404,
            `'${runtime}' exited with code 127; \`${program}\` is a registered tool of \`${owner}\`.`,
            { exitCode: 127 },
            {
                runtime,
                stage: "execution",
                recovery: `\`${program}\`'s contract: ${contract}.`,
                toolRuntimes: owners,
                tool: program,
                retryable: false,
            },
        );
    }

    async #runExecutor(opts: {
        executor: Executor;
        runtime: string; body: string; cwd: string | null; target: string | null;
        statementEnv?: Readonly<Record<string, string>>;
        ctx: PlurnkSchemeContext;
        pathname: string; entryId: number; lifecycle: LiveSubscription; signal: AbortSignal;
        coordinate?: StreamCoordinate;
        tempPath: string | null;
        onInteractionEntered?: () => void;
    }): Promise<SchemeResult> {
        const { runtime, body, cwd, target, statementEnv, ctx, pathname, entryId, lifecycle, signal, tempPath, coordinate, onInteractionEntered } = opts;
        // {§functionality-model-projection} — a module or Core-owned runtime may bind the invoking Session.
        // The framework's ExecArgs carries no Session identity, so Core binds it here, at the operation.
        const executor = opts.executor.forContext?.(ctx.workspaceId, ctx.sessionId, ctx.writer) ?? opts.executor;
        const db = ctx.db;
        let queue: Promise<void> = Promise.resolve();
        const enqueue = (op: () => Promise<void>): void => {
            queue = queue.then(op, op);
        };
        let result: SchemeResult = Results.failure(
            "scheme:exec",
            "executor-did-not-conclude",
            500,
            `The '${runtime}' executor did not produce a terminal result.`,
            {},
            {
                runtime,
                stage: "execution",
                retryable: false,
            },
        );
        let channelSizes: ReadonlyArray<readonly [string, number]> = [];
        // {§execution-output-identity} — the executor's entry() sink and the narration turn it owns live in their own owner;
        // this spawn's tail settles them.
        const sink = new ExecEntrySink({
            ctx, pathname, signal, executor,
            bindEntryAddress: (parsed, context) => this.bindEntryAddress(parsed, context),
            fetchWeb: this.#fetchWeb,
            materializer: this.#materializer,
            optionalMaterializer: this.#optionalMaterializer,
        });
        const executionFailures: unknown[] = [];
        let envSinkPath: string | null = null;
        let suspendedForShutdown = false;
        const cancelled = (exitCode?: number): SchemeResult => Results.failure(
            "scheme:exec",
            "execution-cancelled",
            499,
            `Execution of '${runtime}' was cancelled by the service.`,
            exitCode === undefined ? {} : { exitCode },
            { runtime, stage: "execution", retryable: false },
        );
        try {
            // A cancellation may land while the environment resolves; a listener added to an
            // already-aborted signal never fires, so the run never receives a dead signal.
            const composed = signal.aborted ? null
                : await EnvFunctionality.resolve(
                    db,
                    ctx.workspaceId,
                    ctx.sessionId,
                    undefined,
                    ctx.hostPaths,
                );
            if (composed !== null) await Exec.#recordEnv(db, entryId, composed.record);
            if (composed !== null && !signal.aborted && this.#envSink !== null && "stdout" in executor.channels) {
                const scratch = this.#sourceScratch(ctx.hostPaths);
                if ((await scratch.unavailable()) === null) {
                    envSinkPath = await scratch.stage(".env", "");
                }
            }
            if (composed === null || signal.aborted) {
                result = cancelled();
            } else try {
                const layeredEnv = statementEnv === undefined ? composed.env : { ...composed.env, ...statementEnv };
                const spawnEnv = envSinkPath === null ? layeredEnv : { ...layeredEnv, PLURNK_ENV: envSinkPath };
                const reported: ExecutorResult = await executor.run({
                    runtime, body, cwd, target, signal,
                    entry: sink.entry,
                    // {§executor-contract} — the executor's signal narrows the execution's, never replaces it.
                    interact: (request, interactionSignal) => {
                        if (ctx.requestInteraction === undefined) {
                            throw new Error("The execution's client interaction capability is unavailable.");
                        }
                        const promise = ctx.requestInteraction(
                            request,
                            interactionSignal === undefined ? signal : AbortSignal.any([signal, interactionSignal]),
                            entryId,
                        );
                        onInteractionEntered?.();
                        return promise;
                    },
                    env: spawnEnv,  // SPEC {§exec} {§execution-output-identity}
                    write: (channel, chunk, mimetype) => enqueue(() => ChannelWrite.appendToChannel(db, {
                        producerSessionId: ctx.sessionId,
                        entryId, channel, chunk, mimetype, notify: ctx.streamEventNotify, coordinate,
                    })),
                    setState: (channel, state: ChannelState) => enqueue(() => ChannelWrite.setChannelState(db, {
                        producerSessionId: ctx.sessionId,
                        entryId, channel, state, notify: ctx.streamEventNotify, coordinate,
                    })),
                    emit: (event) => ctx.pushNotice?.(event),
                });
                // Drain the queue so the subscription doesn't close before
                // final chunk events / state transitions have committed.
                await queue;
                try {
                    result = Results.assertChannelProducerResult(reported);
                } catch (cause) {
                    console.error(`Executor '${runtime}' returned an invalid operation result:`, cause);
                    result = Results.failure(
                        "scheme:exec",
                        "executor-invalid-result",
                        500,
                        `The '${runtime}' executor returned an invalid operation result.`,
                        {},
                        {
                            runtime,
                            stage: "result-validation",
                            retryable: false,
                        },
                    );
                }
            } catch (cause) {
                if (cause instanceof GracefulGateSuspendError) {
                    suspendedForShutdown = true;
                } else if (signal.aborted && (cause === signal.reason || (cause instanceof Error && cause.name === "AbortError"))) {
                    // {§executor-results} — an abort rejection is not an executor crash.
                    result = cancelled();
                } else {
                    console.error(`Executor '${runtime}' threw outside its operation result contract:`, cause);
                    result = Results.failure(
                        "scheme:exec",
                        "executor-threw",
                        500,
                        `The '${runtime}' executor failed outside its operation result contract.`,
                        {},
                        {
                            runtime,
                            stage: "execution",
                            retryable: false,
                        },
                    );
                }
            }

            if (!suspendedForShutdown) {
                result = this.#settleExecutionResult({ result, signal, target, runtime, body, ctx });
                if (!signal.aborted && envSinkPath !== null && this.#envSink !== null) {
                    const sinkText = await readFile(envSinkPath, "utf8").catch((cause: unknown) => {
                        if (errnoCode(cause) === "ENOENT") return "";
                        throw cause;
                    });
                    if (sinkText.length > 0) {
                        const sinkRefusal = await this.#envSink({
                            workspaceId: ctx.workspaceId,
                            sessionId: ctx.sessionId,
                            text: sinkText,
                        });
                        if (sinkRefusal !== null) result = sinkRefusal;
                    }
                }
                // {§exec-stream} — the summary sizes the channels this executor declares, in its order.
                channelSizes = await Promise.all(Object.keys(executor.channels).map(async (channel) => [
                    channel,
                    (await db.channel_meta.get<{ contentLength: number }>({ entry_id: entryId, channel }))?.contentLength ?? 0,
                ] as const));
            }
        } catch (cause) {
            executionFailures.push(cause);
        }
        {
            // {§execution-output-identity} — the spawn tail settles the entry chain and its narration turn before anything else.
            const finalizationErrors = [...executionFailures, ...await sink.settle()];
            // {§exec-target-routing} — cleanup cannot rewrite the settled
            // executor result, but an exceptional failure remains observable.
            if (tempPath !== null) {
                await unlink(tempPath).catch((cause: unknown) => {
                    console.error(`Execution source temporary cleanup failed for '${tempPath}':`, cause);
                });
            }
            if (envSinkPath !== null) {
                await unlink(envSinkPath).catch((cause: unknown) => {
                    if (errnoCode(cause) !== "ENOENT") {
                        console.error(`Execution PLURNK_ENV scratch cleanup failed for '${envSinkPath}':`, cause);
                    }
                });
            }
            if (suspendedForShutdown) {
                lifecycle.detach();
                if (finalizationErrors.length === 1) throw finalizationErrors[0];
                if (finalizationErrors.length > 1) {
                    throw new AggregateError(finalizationErrors, `Execution narration ${sink.narrationTurnId ?? "unknown"} failed to settle`);
                }
                return { status: 202 };
            }
            try {
                await lifecycle.close(result, Exec.#closeSummary(`${Exec.manifest.name}://${pathname}`, result, channelSizes));
            } catch (cause) { finalizationErrors.push(cause); }
            if (finalizationErrors.length === 1) throw finalizationErrors[0];
            if (finalizationErrors.length > 1) {
                throw new AggregateError(finalizationErrors, `Execution narration ${sink.narrationTurnId ?? "unknown"} failed to settle`);
            }
        }
        return result;
    }

    // One valid truth for the settled execution: the service's own abort
    // knowledge outranks a driver's claim, and a shell's 127 on a tool's name is that tool's refusal
    // ({§exec-target-routing}).
    #settleExecutionResult(args: {
        result: SchemeResult; signal: AbortSignal;
        target: string | null; runtime: string; body: string; ctx: PlurnkSchemeContext;
    }): SchemeResult {
        const { signal, target, runtime, body, ctx } = args;
        let { result } = args;
        const cancelled = (exitCode?: number): SchemeResult => Results.failure(
            "scheme:exec",
            "execution-cancelled",
            499,
            `Execution of '${runtime}' was cancelled by the service.`,
            exitCode === undefined ? {} : { exitCode },
            { runtime, stage: "execution", retryable: false },
        );
        const exitCode = typeof result.exitCode === "number" ? result.exitCode : null;
        // The service's own abort knowledge outranks a driver's claim: a
        // spawn we reaped did not succeed, whatever it resolved under abort.
        if (signal.aborted && result.status < 400) {
            result = cancelled(exitCode ?? undefined);
        } else if (result.status < 400 && exitCode === 127 && target === null) {
            result = this.#namedToolFallThrough(result, runtime, body, ctx);
        }
        return result;
    }

    // {§exec-stream} — the stream's address, how its settled result ended, and each declared channel's size.
    static #closeSummary(address: string, result: SchemeResult, channels: ReadonlyArray<readonly [string, number]>): string {
        const ended = Results.isFailed(result) ? result.problem.title.toLowerCase()
            : typeof result.exitCode === "number" ? `completed (exit ${result.exitCode})` : "completed";
        const sizes = channels.map(([channel, size]) => `${channel}=${size} bytes`).join(", ");
        return `${address} ${ended}${sizes === "" ? "" : `; ${sizes}`}`;
    }

    // {§question-tool} {§session-causal-admission} Rebind surviving `plurnk.question` stream subscriptions
    // and client-interaction waiters on boot so human answers resume the parked (`202`) loop seamlessly.
    rehydrateQuestionInteractions(args: {
        readonly db: PlurnkSchemeContext["db"];
        readonly rows: readonly RehydratableQuestionRow[];
        readonly rehydrateInteraction: (
            row: RehydratableQuestionRow,
            signal: AbortSignal,
        ) => ReturnType<NonNullable<PlurnkSchemeContext["requestInteraction"]>>;
        readonly streamEventNotify?: StreamEventNotify;
        readonly wakeSessionNotify?: WakeSessionNotify;
    }): void {
        const { db, rows, rehydrateInteraction, streamEventNotify, wakeSessionNotify } = args;
        for (const row of rows) {
            const coordMatch = row.source === null ? null : /^log:\/\/\/(\d+)\/(\d+)\/(\d+)\//u.exec(row.source);
            const coordinate: StreamCoordinate | undefined = coordMatch === null
                ? undefined
                : {
                    loop_seq: Number(coordMatch[1]),
                    turn_seq: Number(coordMatch[2]),
                    sequence: Number(coordMatch[3]),
                };
            const controller = new AbortController();
            this.#activeAborts.set(row.subscriptionId, {
                workspaceId: row.workspaceId,
                sessionId: row.sessionId,
                turnId: row.turnId,
                pathname: row.pathname,
                runtime: "plurnk",
                effect: "read",
                isQuestion: true,
                controller,
                settled: true,
                backgrounded: true,
            });
            const lifecycle = new LiveSubscription({
                db,
                registry: this.liveSubscriptions(),
                identity: {
                    workspaceId: row.workspaceId,
                    sessionId: row.sessionId,
                    entryId: row.entryId,
                    target: `${Exec.manifest.name}://${row.pathname}`,
                    subscriptionId: row.subscriptionId,
                    scheme: Exec.manifest.name,
                    ...coordinate,
                },
                handle: { cancel: () => controller.abort(ExecAbort.teardownReason()) },
                reaperLoopId: row.loopId,
                release: () => {
                    this.#activeAborts.delete(row.subscriptionId);
                    this.#activeSpawns.delete(row.subscriptionId);
                },
                notify: streamEventNotify,
                wake: wakeSessionNotify,
            });
            const waitPromise = rehydrateInteraction(row, controller.signal);
            const tail = (async (): Promise<SchemeResult> => {
                try {
                    const resolution = await waitPromise;
                    const text = `${JSON.stringify(resolution, null, 2)}\n`;
                    await ChannelWrite.appendToChannel(db, {
                        producerSessionId: row.sessionId,
                        entryId: row.entryId,
                        channel: "results",
                        chunk: text,
                        mimetype: "application/json",
                        notify: streamEventNotify,
                        coordinate,
                    });
                    await ChannelWrite.setChannelState(db, {
                        producerSessionId: row.sessionId,
                        entryId: row.entryId,
                        channel: "results",
                        state: "closed",
                        notify: streamEventNotify,
                        coordinate,
                    });
                    const size = (await db.channel_meta.get<{ contentLength: number }>({
                        entry_id: row.entryId,
                        channel: "results",
                    }))?.contentLength ?? text.length;
                    const result: SchemeResult = { status: 200, attrs: { action: resolution.action } };
                    await lifecycle.close(
                        result,
                        Exec.#closeSummary(`${Exec.manifest.name}://${row.pathname}`, result, [["results", size]]),
                    );
                    return result;
                } catch (cause) {
                    if (cause instanceof GracefulGateSuspendError) {
                        lifecycle.detach();
                        return { status: 202 };
                    }
                    await ChannelWrite.setChannelState(db, {
                        producerSessionId: row.sessionId,
                        entryId: row.entryId,
                        channel: "results",
                        state: "errored",
                        notify: streamEventNotify,
                        coordinate,
                    });
                    const result: SchemeResult = Results.failure(
                        "scheme:exec",
                        "execution-cancelled",
                        499,
                        "Execution of 'plurnk' was cancelled by the service.",
                        {},
                        { runtime: "plurnk", stage: "execution", retryable: false },
                    );
                    await lifecycle.close(
                        result,
                        Exec.#closeSummary(`${Exec.manifest.name}://${row.pathname}`, result, [["results", 0]]),
                    );
                    return result;
                }
            })();
            this.#activeSpawns.set(row.subscriptionId, tail);
            void tail.catch((cause: unknown) => {
                console.error("Rehydrated question execution failed to settle:", cause);
            });
        }
    }

    async find(statement: FindStatement, ctx: CoreSchemeCallContext): Promise<FindResult> {
        const core = this.coreContext(ctx);
        const target = statement.target;
        const pathname = target?.kind === "url" ? entryCoordinateOf(target, "namespace").pathname : "";
        const segment = /^\/([^/*?[\]{}]+)(?:\/|$)/u.exec(pathname)?.[1];
        const runtime = segment === undefined ? undefined : core.executors?.entry(segment, core.workspaceId)?.executor;
        const manifest: SchemeManifest = runtime != null
            ? {
                ...Exec.manifest,
                channels: Object.fromEntries(Object.entries(runtime.channels).map(([name, decl]) => [name, decl.mimetype])),
                defaultChannel: runtime.defaultChannel,
            }
            : segment === undefined && target?.kind === "url" && PathSyntax.hasGlob(pathname)
                ? { ...Exec.manifest, channels: {} }
                : Exec.manifest;
        return EntryFind.findWorkspaceEntries(statement, core, manifest, { });
    }

    async readEntry(pathname: string, ctx: CoreSchemeCallContext): Promise<ReadEntryResult> {
        const core = this.coreContext(ctx);
        return "entries" in ctx
            ? ctx.entries.read(pathname)
            : EntryCrud.readEntry({ authority: "", pathname }, core, Exec.manifest.name);
    }

    async writeEntry(pathname: string, entry: EntryData, ctx: CoreSchemeCallContext): Promise<WriteEntryResult> {
        const core = this.coreContext(ctx);
        return "entries" in ctx
            ? ctx.entries.write(pathname, entry)
            : EntryCrud.writeEntry({ authority: "", pathname }, entry, core, Exec.manifest.name);
    }

    async deleteEntry(pathname: string, ctx: CoreSchemeCallContext): Promise<DeleteEntryResult> {
        const core = this.coreContext(ctx);
        return "entries" in ctx
            ? ctx.entries.delete(pathname)
            : EntryCrud.deleteEntry({ authority: "", pathname }, core, Exec.manifest.name);
    }
}
