import { HOST_EXEC_RUNTIMES, TurnDisposition, isExecution, type ForkStatement, type ParsedPath, type PlurnkOp, type PlurnkStatement, type ProblemDetails, type WorkStatement } from "@plurnk/plurnk-contracts";
import type { Db } from "../sql/Db.ts";
import type ExecutorRegistry from "../schemes/ExecutorRegistry.ts";
import type SchemeRegistry from "../schemes/SchemeRegistry.ts";
import ExecOutputScheme from "../schemes/ExecOutputScheme.ts";
import PassiveStreams from "../schemes/PassiveStreams.ts";
import { execRouteOf } from "../sql/exec-runtime.ts";
import Results from "../sql/results.ts";
import SessionCapabilities from "../session/SessionCapabilities.ts";
import SessionOwners from "../session/SessionOwners.ts";
import { schemeNameOf } from "../sql/plurnk-uri.ts";
import type { PlurnkSchemeContext, WriterTier } from "../schemes/scheme-types.ts";
import type { DispatchResult } from "./Dispatcher.ts";

export type StorageAdmissionCheck = (args: {
    readonly workspaceId: number;
    readonly estimatedDeltaBytes?: number;
    readonly operation: string;
}) => Promise<ProblemDetails | null>;

const hasEffectForInvocation = (
    executor: unknown,
): executor is { readonly effectForInvocation: (target: string | null, body?: string, workspaceId?: number) => string } =>
    typeof executor === "object"
    && executor !== null
    && "effectForInvocation" in executor
    && typeof executor.effectForInvocation === "function";

export type SessionFamilySelectionResolver = (args: {
    readonly family: "skills" | "mcp";
    readonly workspaceId: number;
    readonly sessionId: number;
}) => Promise<ReadonlyMap<string, { readonly enabled: boolean; readonly posture?: "opt-in"; readonly disabledBy?: string }> | null>;

const HOST_EXEC_SET: ReadonlySet<string> = new Set(HOST_EXEC_RUNTIMES);

const mcpServerOfDocPath = (pathname: string): string | null => {
    if (pathname === "/servers" || pathname.startsWith("/servers/")) return null;
    const segments = pathname.split("/").filter((s) => s.length > 0);
    if (segments.length === 0) return null;
    const first = segments[0] ?? "";
    const runtime = segments.length === 1
        ? (first.endsWith(".md")
            ? first.slice(0, -".md".length)
            : first.endsWith(".json")
                ? first.slice(0, -".json".length)
                : null)
        : first;
    if (
        runtime === null
        || runtime.length === 0
        || runtime === "plurnk"
        || runtime === "AGENTS"
        || runtime === "AGENTS.local"
        || HOST_EXEC_SET.has(runtime)
    ) {
        return null;
    }
    return runtime;
};
// SPEC {§scheme-surface}: writer must be in target scheme's manifest.writableBy.
// read/find are not gated — they read, never mutating an entry.
const MUTATING_OPS: ReadonlySet<PlurnkOp> = new Set(["edit", "send", "copy", "move", "kill", "fork", "work"]);

export default class DispatchAdmission {
    // {§matcher-prefix-claims} — a matcher the parser could not read refuses its one operation with the parser's
    // diagnostic and working form: the operation's own row, soft on the rail, never a contract strike.
    static unreadableMatcher(statement: PlurnkStatement): DispatchResult | null {
        const matchers = statement.op === "copy" || statement.op === "move"
            ? [statement.source.matcher, statement.destination.matcher]
            : ["matcher" in statement ? statement.matcher : null];
        const unreadable = matchers.find((matcher) => matcher !== null && matcher !== undefined && matcher.dialect === "unreadable");
        if (unreadable === undefined || unreadable === null || unreadable.dialect !== "unreadable") return null;
        return Results.failure("grammar:matcher", "unreadable-pattern", 400, unreadable.message, {},
            { stage: "matcher", recovery: unreadable.recovery, retryable: false });
    }

    readonly #db: Db;
    readonly #schemes: SchemeRegistry;
    readonly #executors: () => ExecutorRegistry | undefined;
    readonly #checkStorageAdmission: StorageAdmissionCheck | undefined;
    readonly #resolveSessionFamilySelection: SessionFamilySelectionResolver | undefined;
    readonly #failure: (code: string, status: number, detail: string, fields?: Readonly<Record<string, unknown>>, extensions?: Readonly<Record<string, unknown>>) => DispatchResult;

    constructor({
        db,
        schemes,
        executors,
        checkStorageAdmission,
        resolveSessionFamilySelection,
        failure,
    }: {
        db: Db;
        schemes: SchemeRegistry;
        executors: () => ExecutorRegistry | undefined;
        checkStorageAdmission?: StorageAdmissionCheck;
        resolveSessionFamilySelection?: SessionFamilySelectionResolver;
        failure: (code: string, status: number, detail: string, fields?: Readonly<Record<string, unknown>>, extensions?: Readonly<Record<string, unknown>>) => DispatchResult;
    }) {
        this.#db = db;
        this.#schemes = schemes;
        this.#executors = executors;
        this.#checkStorageAdmission = checkStorageAdmission;
        this.#resolveSessionFamilySelection = resolveSessionFamilySelection;
        this.#failure = failure;
    }

    // SPEC {§scheme-surface}: engine rejects writes whose origin is outside the target
    // scheme's manifest.writableBy.
    // - Read-side ops (READ and FIND) are not gated.
    // - SEND broadcast (path=null) has no target scheme; not gated.
    // - COPY: dst scheme writableBy applies.
    // - MOVE: both src (delete) and dst (write) schemes' writableBy apply.
    checkWritable(statement: PlurnkStatement, origin: WriterTier, workspaceId: number): DispatchResult | null {
        if (!isExecution(statement) && !MUTATING_OPS.has(statement.op)) return null;
        if (TurnDisposition.is(statement) || statement.op === "send" && statement.target === null) return null;

        // Execution admission is governed by EffectPolicy and proposal disposition,
        // not by stored `exec://` entry writability.
        if (isExecution(statement)) {
            return null;
        }

        // {§stream-control}: process control and facet-claimed send are not writes to
        // stored output. The workspace execution binding owns kill and send.
        if (statement.op === "kill" || statement.op === "send") {
            const target = schemeNameOf(statement.target);
            if (statement.op === "kill" && target === "exec") {
                return null;
            }
            if (target !== null && this.#schemes.isRuntimeScheme(target, workspaceId)) {
                const handler = this.#schemes.get(target, workspaceId);
                if (statement.op === "send" || !(handler instanceof ExecOutputScheme) || handler.kills(statement.target)) {
                    return null;
                }
            }
        }

        // Session control (fork/work → session://<name>, spawn or fork) is gated by session://'s writableBy — its
        // body is a seed prompt, not a dst path, so the entry-copy dst-parse below doesn't apply.
        // {§machine-processes}
        if (this.#isSessionControl(statement)) return this.#denyIfDisallowed("session", origin, workspaceId, statement.target);

        if (statement.op === "copy" || statement.op === "move") {
            const dst = statement.destination.target;
            const dstScheme = schemeNameOf(dst);
            const dstDenial = this.#denyIfDisallowed(dstScheme, origin, workspaceId, dst);
            if (dstDenial !== null) return dstDenial;
            if (statement.op === "move") {
                const srcScheme = schemeNameOf(statement.source.target);
                if (srcScheme !== dstScheme) {
                    const srcDenial = this.#denyIfDisallowed(srcScheme, origin, workspaceId, statement.source.target);
                    if (srcDenial !== null) return srcDenial;
                }
            }
            return null;
        }

        const target = schemeNameOf(statement.target);
        const denial = this.#denyIfDisallowed(target, origin, workspaceId, statement.target);
        // {§send} — send addresses recipients, not otherwise
        // read-only resources. State that boundary without guessing whether the
        // model intended a reply, deletion, or directed message.
        if (denial !== null && statement.op === "send" && origin === "model") {
            return this.#failure(
                "send-target-not-a-recipient",
                400,
                "The addressed scheme is not a send recipient.",
                {},
                {
                    target: statement.target?.raw ?? String(target),
                    stage: "dispatch",
                    retryable: false,
                },
            );
        }
        // {§turn-source-resources} {§diagnostic-observation} — turn-source schemes retain immutable
        // archive evidence; curating active packet rows uses bare log:/// coordinates.
        if (denial !== null && statement.op === "kill" && origin === "model"
            && (target === "ops" || target === "reasoning" || target === "note")) {
            const manifest = this.#schemes.manifestAt(target, statement.target, workspaceId);
            return this.#failure(
                "writer-forbidden",
                403,
                `Writer '${origin}' cannot modify scheme '${target}'.`,
                {},
                {
                    writer: origin,
                    scheme: target,
                    allowedWriters: [...(manifest?.writableBy ?? [])],
                    recovery: 'mcp({ server: "plurnk", tool: "kill", aside: "...", arguments: { path: "log:///<loop>/<turn>/<seq>" } })',
                    retryable: false,
                },
            );
        }
        return denial;
    }

    // {§execution-output-identity} The manifest that governs the coordinate decides: a runtime
    // scheme's facet may make its claimed resources writable where the stored output is not.
    #denyIfDisallowed(schemeName: string | null, origin: WriterTier, workspaceId: number, target: ParsedPath | null = null): DispatchResult | null {
        if (schemeName === null) return null;
        const handler = this.#schemes.get(schemeName, workspaceId);
        if (handler === undefined) return null;
        const manifest = this.#schemes.manifestAt(schemeName, target, workspaceId);
        if (manifest === undefined) throw new Error(`registered scheme '${schemeName}' has no manifest`);
        if (manifest.writableBy.includes(origin)) return null;
        return this.#failure(
            "writer-forbidden",
            403,
            `Writer '${origin}' cannot modify scheme '${schemeName}'.`,
            {},
            {
                writer: origin,
                scheme: schemeName,
                allowedWriters: [...manifest.writableBy],
                retryable: false,
            },
        ); // {§scheme-surface}
    }

    async #checkDynamicPassiveWritable(
        statement: PlurnkStatement,
        ctx: PlurnkSchemeContext,
    ): Promise<DispatchResult | null> {
        const { op } = statement;
        if (op === "read" || op === "find" || op === "note" || op === "done" || op === "fail" || TurnDisposition.is(statement) || isExecution(statement) || this.#isSessionControl(statement)) {
            return null;
        }
        const denyDynamic = async (target: ParsedPath | null): Promise<DispatchResult | null> => {
            const schemeName = schemeNameOf(target);
            if (schemeName === null || this.#schemes.get(schemeName, ctx.workspaceId) !== undefined) return null;
            const manifest = await PassiveStreams.manifest(this.#db, ctx.workspaceId, target);
            if (manifest === null) return null;
            if (op === "send" && ctx.writer === "model") {
                return this.#failure(
                    "send-target-not-a-recipient",
                    400,
                    "The addressed scheme is not a send recipient.",
                    {},
                    {
                        target: target?.raw ?? schemeName,
                        stage: "dispatch",
                        retryable: false,
                    },
                );
            }
            if (op === "kill") {
                return this.#failure(
                    "passive-stream-read-only",
                    403,
                    `Passive stream scheme '${schemeName}' is producer-owned and cannot be killed by '${ctx.writer}'.`,
                    {},
                    {
                        writer: ctx.writer,
                        scheme: schemeName,
                        allowedWriters: [],
                        retryable: false,
                    },
                );
            }
            return this.#failure(
                "writer-forbidden",
                403,
                `Writer '${ctx.writer}' cannot modify scheme '${schemeName}'.`,
                {},
                {
                    writer: ctx.writer,
                    scheme: schemeName,
                    allowedWriters: [...manifest.writableBy],
                    retryable: false,
                },
            );
        };
        if (op === "copy" || op === "move") {
            const dstDenial = await denyDynamic(statement.destination.target);
            if (dstDenial !== null) return dstDenial;
            if (op === "move") {
                const srcDenial = await denyDynamic(statement.source.target);
                if (srcDenial !== null) return srcDenial;
            }
            return null;
        }
        return denyDynamic(statement.target);
    }

    // {§question-tool} {§session-ownership} — gate scheme writability, unattended interaction tools,
    // and unreadable matchers before proposal handling or execution.
    async admit(
        statement: PlurnkStatement,
        ctx: PlurnkSchemeContext,
    ): Promise<DispatchResult | null> {
        const writable = this.checkWritable(statement, ctx.writer, ctx.workspaceId);
        if (writable !== null) return writable;
        const dynamicWritable = await this.#checkDynamicPassiveWritable(statement, ctx);
        if (dynamicWritable !== null) return dynamicWritable;
        const matcherDenial = DispatchAdmission.unreadableMatcher(statement);
        if (matcherDenial !== null) return matcherDenial;
        const capabilityDenial = await SessionCapabilities.admitStatement({
            db: this.#db,
            schemes: this.#schemes,
            statement,
            ctx,
        });
        if (capabilityDenial !== null) return capabilityDenial;
        const sessionMcpDenial = await this.#admitSessionMcpSelection(statement, ctx);
        if (sessionMcpDenial !== null) return sessionMcpDenial;
        if (isExecution(statement)) {
            const executors = this.#executors();
            const route = execRouteOf(statement);
            const runtime = route.runtime;
            const entry = executors?.entry(runtime, ctx.workspaceId);
            if (entry !== undefined && entry.available && entry.executor !== null) {
                const registry = executors?.toolRegistry(runtime, ctx.workspaceId) ?? null;
                const target = route.target === null ? null : route.target.raw;
                const registeredTool = registry?.tools.find((candidate) => candidate.target === target);
                if (registry === null || registeredTool !== undefined) {
                    const runtimeInteracts = entry.executor.manifest.traits?.includes("interaction") === true;
                    const toolInteracts = registeredTool?.traits?.includes("interaction") === true;
                    if (runtimeInteracts || toolInteracts) {
                        const toolName = runtimeInteracts ? runtime : registeredTool!.target;
                        const owner = await SessionOwners.read(this.#db, ctx.sessionId);
                        if (!SessionOwners.receives(owner, toolName)) {
                            return Results.failure(
                                "interaction:request",
                                "interaction-unsupported",
                                501,
                                `No recipient implements '${toolName}' for this session.`,
                                {},
                                {
                                    toolName,
                                    retryable: false,
                                },
                            );
                        }
                    }
                }
            }
        }
        return this.#checkStorageQuota(statement, ctx);
    }

    // {§storage-quota} Three-zone storage write admission: conversational turns, reads,
    // log/entry/file kills, shrinking edits, same-scheme moves, `plurnk.question`, and
    // `plurnk.storage` stay admitted inside reserved headroom; growing writes, copies,
    // spawns, and non-exempt host executions return 507 Insufficient Storage when exceeded.
    async #checkStorageQuota(
        statement: PlurnkStatement,
        ctx: PlurnkSchemeContext,
    ): Promise<DispatchResult | null> {
        if (this.#checkStorageAdmission === undefined) return null;
        // Internal LoopDocs reference materialization (`plurnk:///`, `mcp:///`) runs inside reserved headroom
        // so models and clients can still read tool/storage documentation while exceeded.
        if (
            ctx.writer === "_plurnk"
            && statement.op === "edit"
            && statement.target?.kind === "url"
            && (statement.target.scheme === "plurnk" || statement.target.scheme === "mcp")
        ) {
            return null;
        }
        if (isExecution(statement)) {
            const route = execRouteOf(statement);
            if (route.runtime === "plurnk") {
                const target = route.target?.raw ?? null;
                if (target === "question" || target === "storage") return null;
                const entry = this.#executors()?.entry("plurnk", ctx.workspaceId);
                if (hasEffectForInvocation(entry?.executor)) {
                    const effect = entry.executor.effectForInvocation(target, statement.body ?? "", ctx.workspaceId);
                    if (effect === "read" || effect === "pure") return null;
                }
            }
            const problem = await this.#checkStorageAdmission({
                workspaceId: ctx.workspaceId,
                operation: route.runtime,
            });
            return problem === null ? null : Results.assert({ status: 507, problem });
        }
        if (statement.op === "edit") {
            const body = statement.body ?? "";
            // Pure emptying/deletion edits shrink storage and remain admitted.
            if (body.length === 0) return null;
            const problem = await this.#checkStorageAdmission({
                workspaceId: ctx.workspaceId,
                estimatedDeltaBytes: Buffer.byteLength(body, "utf8"),
                operation: "edit",
            });
            return problem === null ? null : Results.assert({ status: 507, problem });
        }
        if (statement.op === "copy") {
            const problem = await this.#checkStorageAdmission({
                workspaceId: ctx.workspaceId,
                operation: "copy",
            });
            return problem === null ? null : Results.assert({ status: 507, problem });
        }
        if (statement.op === "move") {
            const srcScheme = schemeNameOf(statement.source.target);
            const dstScheme = schemeNameOf(statement.destination.target);
            if (srcScheme === dstScheme) return null;
            const problem = await this.#checkStorageAdmission({
                workspaceId: ctx.workspaceId,
                operation: "move",
            });
            return problem === null ? null : Results.assert({ status: 507, problem });
        }
        if (statement.op === "work" || statement.op === "fork") {
            const problem = await this.#checkStorageAdmission({
                workspaceId: ctx.workspaceId,
                operation: statement.op,
            });
            return problem === null ? null : Results.assert({ status: 507, problem });
        }
        return null;
    }

    async #admitSessionMcpSelection(
        statement: PlurnkStatement,
        ctx: PlurnkSchemeContext,
    ): Promise<DispatchResult | null> {
        if (ctx.writer !== "model" || this.#resolveSessionFamilySelection === undefined || TurnDisposition.is(statement)) {
            return null;
        }
        let targetServer: string | null = null;
        if (isExecution(statement)) {
            const { runtime } = execRouteOf(statement);
            if (runtime !== "plurnk" && !HOST_EXEC_SET.has(runtime)) {
                targetServer = runtime;
            }
        } else {
            const checkPath = (target: ParsedPath | null): string | null => {
                const scheme = schemeNameOf(target);
                if (scheme === null || scheme === "plurnk" || HOST_EXEC_SET.has(scheme)) return null;
                return this.#schemes.isRuntimeScheme(scheme, ctx.workspaceId) ? scheme : null;
            };
            if (statement.op === "copy" || statement.op === "move") {
                targetServer = checkPath(statement.source.target) ?? checkPath(statement.destination.target);
            } else if ("target" in statement) {
                targetServer = checkPath(statement.target);
            }
        }
        if (targetServer === null) return null;
        const selection = await this.#resolveSessionFamilySelection({
            family: "mcp",
            workspaceId: ctx.workspaceId,
            sessionId: ctx.sessionId,
        });
        if (selection === null) return null;
        const item = selection.get(targetServer);
        if (item === undefined || item.enabled) return null;
        const isResident = this.#executors()?.availableRuntimes(ctx.workspaceId).includes(targetServer) === true;
        if (!isResident && item.posture !== "opt-in") return null;
        const unlocked = item.posture === "opt-in" || item.disabledBy === "persona" || item.disabledBy === "model";
        return Results.failure(
            "functionality",
            "alias-disabled",
            403,
            `MCP server '${targetServer}' is not enabled in this session.`,
            {},
            {
                family: "mcp",
                alias: targetServer,
                ...(item.posture === "opt-in" ? { posture: "opt-in" } : {}),
                ...(item.disabledBy !== undefined ? { disabledBy: item.disabledBy } : {}),
                ...(unlocked
                    ? {
                        recovery: `mcp({ server: "plurnk", tool: "mcp", aside: "...", arguments: { alias: ${JSON.stringify(targetServer)}, enabled: true, scope: "session" } })`,
                    }
                    : {}),
                retryable: false,
            },
        );
    }

    async referenceVisibility(ctx: PlurnkSchemeContext, scheme?: string): Promise<(pathname: string) => boolean> {
        const [ownerVisibility, effective, mcpSelection] = await Promise.all([
            SessionOwners.referenceVisibility(this.#db, ctx.workspaceId, ctx.sessionId, this.#executors()),
            SessionCapabilities.resolveEffective(this.#db, ctx),
            scheme === "mcp" && ctx.writer === "model" && this.#resolveSessionFamilySelection !== undefined
                ? this.#resolveSessionFamilySelection({
                    family: "mcp",
                    workspaceId: ctx.workspaceId,
                    sessionId: ctx.sessionId,
                })
                : Promise.resolve(null),
        ]);
        const isMcpSessionVisible = (pathname: string): boolean => {
            if (mcpSelection === null) return true;
            const server = mcpServerOfDocPath(pathname);
            return server === null || mcpSelection.get(server)?.enabled === true;
        };
        if (effective.scope === null && mcpSelection === null) return ownerVisibility;
        return (pathname: string) =>
            ownerVisibility(pathname)
            && isMcpSessionVisible(pathname)
            && (effective.scope === null || SessionCapabilities.isReferenceDocumentVisible(
                effective.scope,
                pathname,
                scheme,
            ));
    }

    // Session control is FORK/WORK (grammar 0.74.55), not COPY — its body
    // is the new session's seed prompt, not a destination path. The COPY gates and ResourceMutations.handleCopy
    // branch on this so they never parse the prompt as a dst path.
    #isSessionControl(statement: PlurnkStatement): statement is ForkStatement | WorkStatement {
        return statement.op === "fork" || statement.op === "work"; // session control targets session://<name> (grammar 0.74.55)
    }
}
