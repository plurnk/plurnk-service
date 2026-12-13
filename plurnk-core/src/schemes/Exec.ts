import { parsePath } from "@plurnk/plurnk-parser";
import { PathSyntax, errnoCode, isExecutionOp, isRecord, type ExecStatement, type FindStatement, type KillStatement, type LineMarker } from "@plurnk/plurnk-contracts";
import type { ChannelState, ExecResult as ExecutorResult, Executor, Effect } from "@plurnk/plurnk-execs";
import {
    InvalidOperationResultError,
    Slicer,
    type ProposalApplyRequest,
    type SchemeHandler,
    type WebMaterializer,
} from "@plurnk/plurnk-schemes";
import { EDIT_NOOP_DETAIL, EditCollision, LineAnchors, editReceipt } from "../content/index.ts";
import PatternEdits from "../content/pattern-edits.ts";
import { contentHash } from "../core/content-hash.ts";
import { contentWeight } from "../core/content-weight.ts";
import ChannelSegments from "../core/ChannelSegments.ts";
import PatternSelection from "../core/PatternSelection.ts";
import EntryManifest from "./_entry-manifest.ts";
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
import { readFile, unlink } from "node:fs/promises";
import { extname, isAbsolute, resolve } from "node:path";
import { CoreSchemeAdapterBase } from "../core/CoreSchemeServices.ts";
import type { RegistryEntry } from "../core/ExecutorRegistry.ts";
import type { CoreSchemeCallContext } from "../core/CoreSchemeServices.ts";
import Results, { type SchemeResult, type SchemeResultBase } from "../core/results.ts";
import { setTimeout as delay } from "node:timers/promises";
import ExecScheduler, { readExecConcurrency } from "./ExecScheduler.ts";
import type HostPaths from "../core/HostPaths.ts";
import ExecScratch from "./ExecScratch.ts";
import { execRouteOf } from "./exec-runtime.ts";
import ExecEntrySink, { type WebFetch } from "./exec-entry-sink.ts";
import {
    admitRuntime,
    admitTool,
    checkInvocationShape,
    inspectScriptTarget,
    namedToolFallThrough,
    prepareInvocation,
    refuseExec,
    routeExecTarget,
} from "./ExecAdmission.ts";
import {
    formatExecCloseSummary,
    rehydrateExecQuestionInteractions,
    type ActiveExecAbortEntry,
} from "./ExecQuestionRehydration.ts";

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

export type { WebFetch } from "./exec-entry-sink.ts";
export interface ExecEnvSinkOutcome {
    readonly refusal: SchemeResult | null;
    readonly admitted: readonly string[];
}
export type ExecEnvSink = (args: {
    readonly workspaceId: number;
    readonly sessionId: number;
    readonly text: string;
}) => Promise<ExecEnvSinkOutcome | SchemeResult | null>;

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

    #activeAborts = new Map<number, ActiveExecAbortEntry>();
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

    // {§stream-control} — address granularity governs execution KILL:
    //   - Whole address (`exec:///<runtime>/<id>`): stop live stream, or `204` no-op on terminated stream (output stays readable).
    //   - Scoped (`#channel`, `range`, or `pattern`): `409 stream-active` while live; delete or trim output once terminated.
    async kill(statement: KillStatement, ctx: CoreSchemeCallContext): Promise<SchemeResultBase> {
        if (statement.target?.kind !== "url") throw new InvalidOperationResultError("Execution KILL requires a runtime URL.");
        const { scheme } = statement.target;
        const { pathname } = entryCoordinateOf(statement.target, "namespace");
        const core = this.coreContext(ctx);
        const fragment = statement.target.fragment;
        const hasOutputScope = fragment !== null || statement.lineMarker !== null || statement.matcher !== null;
        const baseTarget = renderAddress({ scheme, authority: "", pathname });

        const refuseActiveScoped = (): SchemeResultBase => Results.failure(
            "scheme:exec",
            "stream-active",
            409,
            `Stream ${baseTarget} is still active; stop it before deleting or trimming output.`,
            {},
            {
                target: baseTarget,
                recovery: `mcp({ server: "plurnk", tool: "kill", aside: "stop stream", arguments: { path: ${JSON.stringify(baseTarget)} } })`,
                retryable: false,
            },
        );

        if (scheme === Exec.manifest.name) {
            for (const [subscriptionId, entry] of this.#activeAborts) {
                if (entry.workspaceId === core.workspaceId && entry.pathname === pathname) {
                    if (hasOutputScope) return refuseActiveScoped();
                    if (core.writer === "model") this.liveSubscriptions().asked(subscriptionId, core.sessionId);
                    entry.controller.abort(ExecAbort.killReason(null));
                    if (!await this.liveSubscriptions().cancel(subscriptionId)) {
                        throw new Error(`Active execution subscription ${subscriptionId} has no cancellation owner.`);
                    }
                    return { status: 200 };
                }
            }
        }
        if (scheme === Exec.manifest.name) {
            const existing = await core.db.crud_find_workspace_entry.get<{ id: number; default_channel: string }>({
                workspace_id: core.workspaceId,
                scheme: Exec.manifest.name,
                authority: "",
                pathname,
            });
            if (existing !== undefined) {
                const activeSub = await ChannelWrite.findActiveSubscription(core.db, { entryId: existing.id });
                if (activeSub !== null) {
                    if (hasOutputScope) return refuseActiveScoped();
                    if (core.writer === "model") this.liveSubscriptions().asked(activeSub.id, core.sessionId);
                    if (await this.liveSubscriptions().cancel(activeSub.id)) {
                        return { status: 200 };
                    }
                    return refuseActiveScoped();
                }
                if (!hasOutputScope) {
                    const terminal = await ChannelWrite.execTerminalStatus(core.db, {
                        workspaceId: core.workspaceId,
                        scheme: Exec.manifest.name,
                        authority: "",
                        pathname,
                    });
                    return {
                        status: 204,
                        ...(terminal === null ? {} : { terminalStatus: terminal }),
                    };
                }
                return this.#killSettledOutput(statement, core, existing, pathname, baseTarget);
            }
        }
        const recovery = await Exec.nearMiss(core, pathname);
        return Results.failure(
            "scheme:exec",
            "stream-not-found",
            404,
            `No stream exists at ${baseTarget}.`,
            {},
            { target: baseTarget, ...(recovery === undefined ? {} : { recovery }) },
        );
    }

    async #killSettledOutput(
        statement: KillStatement,
        core: PlurnkSchemeContext,
        existing: { readonly id: number; readonly default_channel: string },
        pathname: string,
        baseTarget: string,
    ): Promise<SchemeResultBase> {
        const meta = await EntryCrud.readEntryMeta({ authority: "", pathname }, core, Exec.manifest.name);
        if (meta.status !== 200 || meta.entryId === null) {
            return Results.failure("scheme:exec", "stream-not-found", 404, `No stream exists at ${baseTarget}.`, {}, { target: baseTarget });
        }
        const fragment = statement.target?.fragment ?? null;
        const channelNames = Object.keys(meta.channels);
        const channel = fragment ?? (existing.default_channel.length > 0
            ? existing.default_channel
            : (channelNames.length === 1 ? channelNames[0] : ""));
        const channelMeta = channel.length > 0 ? meta.channels[channel] : undefined;
        if (channelMeta === undefined) {
            return Results.failure(
                "scheme:exec",
                "channel-not-found",
                404,
                `Channel #${fragment ?? channel} does not exist at ${baseTarget}.`,
                {},
                { target: baseTarget, requestedChannel: fragment ?? channel, availableChannels: channelNames, retryable: false },
            );
        }

        // Whole-channel delete (`exec:///<runtime>/<id>#<channel>` with no range or pattern).
        if (statement.lineMarker === null && statement.matcher === null) {
            await core.db.crud_delete_channel.get<{ name: string }>({ entry_id: existing.id, name: channel });
            const pruned = await core.db.crud_delete_empty_entry.run({ entry_id: existing.id });
            return {
                status: 200,
                deleted: true,
                channel,
                ...(pruned.changes > 0 ? { entryDeleted: true } : {}),
            };
        }

        // Scoped range and/or pattern trim on a terminated execution channel.
        const originalContent = channelMeta.segmented === 1
            ? await ChannelSegments.readRetainedContent(core.db, existing.id, channel)
            : (channelMeta.content ?? "");
        const receiptIdentity = EntryManifest.channelPath(
            { scheme: Exec.manifest.name, authority: "", pathname },
            channel,
            existing.default_channel,
        );

        let resolvedMarker: LineMarker | null = null;
        if (statement.lineMarker !== null) {
            if (LineAnchors.hasAnchor(statement.lineMarker)) {
                const anchors = LineAnchors.tokens(receiptIdentity, originalContent);
                const resolved = LineAnchors.resolve(anchors, statement.lineMarker);
                if (!resolved.ok) {
                    return Results.failure(
                        "scheme:exec",
                        `line-anchor-${resolved.failure.kind}`,
                        resolved.failure.kind === "invalid" ? 400 : 409,
                        `Line anchor ${resolved.failure.anchor} could not be resolved on ${receiptIdentity}.`,
                        {},
                        { target: receiptIdentity, anchor: resolved.failure.anchor, retryable: false },
                    );
                }
                resolvedMarker = resolved.marker;
            } else {
                resolvedMarker = statement.lineMarker as LineMarker;
            }
            if (channelMeta.segmented === 1 && channelMeta.firstLine > 1) {
                const shift = channelMeta.firstLine - 1;
                const mapped = resolvedMarker.marks.map((mark, index) => {
                    const isLineSlot = resolvedMarker!.marks.length <= 2 || index === 0 || index === 2;
                    return isLineSlot && mark > 0 ? Math.max(1, mark - shift) : mark;
                });
                const [first, ...rest] = mapped;
                if (first !== undefined) resolvedMarker = { marks: [first, ...rest] };
            }
        }

        let edits: Array<{ marker: LineMarker; body: string }>;
        let patternEdit = false;
        if (statement.matcher !== null) {
            patternEdit = true;
            if (PatternEdits.hasUnanchoredEmptyRegexMatch(statement.matcher)) {
                return Results.failure(
                    "scheme:exec",
                    "pattern-empty-match",
                    422,
                    "The regex pattern matches the empty string at every character position; the output is unchanged.",
                    {},
                    { target: receiptIdentity, retryable: false },
                );
            }
            const matched = await PatternSelection.match({
                matcher: statement.matcher,
                content: originalContent,
                mimetype: channelMeta.mimetype,
                target: statement.target!,
                marks: resolvedMarker?.marks,
                ctx: core,
                scheme: Exec.manifest.name,
                operation: "kill",
            });
            if ("result" in matched) return matched.result;
            edits = PatternEdits.replacements(matched.spans, "", {
                content: originalContent,
                mimetype: channelMeta.mimetype,
                dialect: statement.matcher.dialect,
            });
        } else {
            edits = [{ marker: resolvedMarker!, body: "" }];
        }

        const applied = Slicer.lineMarkerEditBatch(originalContent, edits);
        if (applied.status !== 200) {
            return Results.assert({ ...applied, entryId: existing.id, channel });
        }
        const newContent = applied.result ?? "";
        if (newContent === originalContent) {
            return {
                status: 304,
                entryId: existing.id,
                channel,
                detail: EDIT_NOOP_DETAIL,
                ...(applied.scopeNormalizations === undefined ? {} : { scopeNormalizations: applied.scopeNormalizations }),
            };
        }
        const receiptEdits = applied.applied ?? edits;
        if (newContent.length === 0) {
            await core.db.crud_delete_channel.get<{ name: string }>({ entry_id: existing.id, name: channel });
            const pruned = await core.db.crud_delete_empty_entry.run({ entry_id: existing.id });
            return {
                status: 200,
                deleted: true,
                ...(pruned.changes > 0 ? { entryDeleted: true } : {}),
                entryId: existing.id,
                channel,
                editReceipt: editReceipt(originalContent, "", receiptEdits, undefined, receiptIdentity, patternEdit ? { boundaryOnly: true } : undefined),
                ...(applied.scopeNormalizations === undefined ? {} : { scopeNormalizations: applied.scopeNormalizations }),
                ...(applied.merges === undefined ? {} : { merges: applied.merges }),
            };
        }
        const weigh = core.weigh ?? contentWeight;
        const landed = await core.db.ops_update_channel_if_content.get<{ name: string }>({
            entry_id: existing.id,
            name: channel,
            content: newContent,
            mimetype: channelMeta.mimetype,
            weight: weigh(newContent),
            content_hash: contentHash(newContent),
            expected_content: originalContent,
        });
        if (landed === undefined) {
            return EditCollision.result(receiptIdentity, { entryId: existing.id, channel });
        }
        return {
            status: 200,
            entryId: existing.id,
            channel,
            editReceipt: editReceipt(originalContent, newContent, receiptEdits, undefined, receiptIdentity, patternEdit ? { boundaryOnly: true } : undefined),
            ...(applied.scopeNormalizations === undefined ? {} : { scopeNormalizations: applied.scopeNormalizations }),
            ...(applied.merges === undefined ? {} : { merges: applied.merges }),
        };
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
        const resolved = admitRuntime(executors, core.workspaceId, runtime);
        if ("status" in resolved) return resolved;

        this.#prepareExecution();

        const invocation = admitTool(executors, core.workspaceId, resolved, runtime, route.target === null ? null : route.target.raw);
        if ("status" in invocation) return invocation;
        const hasBody = body.length > 0;
        const execTarget = route.target;
        const hasTarget = execTarget !== null;
        const shape = checkInvocationShape(invocation, runtime, execTarget?.raw, hasBody, hasTarget);
        if (shape !== null) return shape;

        const routed = await routeExecTarget(
            core,
            (hostPaths) => this.#sourceScratch(hostPaths),
            Exec.manifest.name,
            { runtime, invocation, execTarget, hasBody },
        );
        if ("status" in routed) return routed;
        const { defaultCwd, resourceSource } = routed;
        let { target } = routed;
        let cwd: string | null = typeof statement.cwd === "string" && statement.cwd.length > 0
            ? (isAbsolute(statement.cwd) ? statement.cwd : resolve(defaultCwd, statement.cwd))
            : defaultCwd;

        // {§exec}: the scope slot is text coordinates, and an execution has none.
        if (statement.lineMarker !== null) return refuseExec(runtime, "scope-unsupported", "An execution takes no scope.", undefined);
        const statementEnv = statement.env !== undefined && Object.keys(statement.env).length > 0
            ? statement.env
            : undefined;
        // {§executor-contract} Options belong to the invoked executor for every source kind.
        const prepared = await prepareInvocation(resolved.executor, {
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
            const inspected = await inspectScriptTarget(core, { runtime, target, cwd, defaultCwd, hasBody });
            if ("status" in inspected) return inspected;
            ({ target, cwd } = inspected);
        }
        if (!hasBody && target === null && resourceSource === null) {
            return refuseExec(
                runtime,
                "input-required",
                `Executable tool '${runtime}' has no executable body or realized target.`,
                undefined,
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
        const stream = await Exec.#openStreamEntry(core, runtime, pathname, isQuestion, target);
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
            // {§exec-target-routing} — the failure stays the owning READ's (#163).
            return Results.assert({ ...read, outcome: "scheme_source_read_failed" });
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
        target: string | null = null,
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
        const effectiveSessionId = core.client?.contextSessionId ?? core.sessionId;
        const seed: EntryData = {
            channels: seedChannels,
            attributes: {
                sessionId: effectiveSessionId,
                ...(target === null ? {} : { target }),
                ...(isQuestion ? { question: 1 } : {}),
            },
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
        return namedToolFallThrough(result, runtime, body, this.coreContext(ctx));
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
        const effectiveSessionId = ctx.client?.contextSessionId ?? ctx.sessionId;
        const executor = opts.executor.forContext?.(ctx.workspaceId, effectiveSessionId, ctx.writer) ?? opts.executor;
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
                        const sinkOutcome = await this.#envSink({
                            workspaceId: ctx.workspaceId,
                            sessionId: ctx.sessionId,
                            text: sinkText,
                        });
                        if (sinkOutcome !== null) {
                            if ("status" in sinkOutcome) {
                                result = sinkOutcome;
                            } else if (sinkOutcome.refusal !== null) {
                                result = sinkOutcome.refusal;
                            } else if (sinkOutcome.admitted.length > 0) {
                                result = { ...result, env: [...sinkOutcome.admitted] };
                            }
                        }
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
        return formatExecCloseSummary(address, result, channels);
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
        rehydrateExecQuestionInteractions({
            schemeName: Exec.manifest.name,
            db: args.db,
            rows: args.rows,
            liveSubscriptions: this.liveSubscriptions(),
            activeAborts: this.#activeAborts,
            activeSpawns: this.#activeSpawns,
            rehydrateInteraction: args.rehydrateInteraction,
            ...(args.streamEventNotify === undefined ? {} : { streamEventNotify: args.streamEventNotify }),
            ...(args.wakeSessionNotify === undefined ? {} : { wakeSessionNotify: args.wakeSessionNotify }),
        });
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
