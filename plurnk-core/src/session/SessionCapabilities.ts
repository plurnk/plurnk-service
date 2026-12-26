import {
    HOST_EXEC_RUNTIMES,
    PathSyntax,
    TurnDisposition,
    intersectSessionCapabilityScopes,
    isExecution,
    isProtectedControlPlaneFilePath,
    isRecord,
    isSessionCapabilitySubset,
    normalizeSessionCapabilityScope,
    parseStoredSessionCapabilityScope,
    sessionAllowsAnyMcpToolOnServer,
    sessionAllowsEntries,
    sessionAllowsFiles,
    sessionAllowsHostExec,
    sessionAllowsMcpServer,
    sessionAllowsMcpTool,
    sessionAllowsNet,
    sessionAllowsSchedule,
    type ParsedPath,
    type PlurnkOp,
    type PlurnkStatement,
    type SessionCapabilityScope,
} from "@plurnk/plurnk-contracts";
import { parsePath } from "@plurnk/plurnk-parser";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { Db } from "../sql/Db.ts";
import FileAddress from "../sql/FileAddress.ts";
import FileSnapshot from "../sql/FileSnapshot.ts";
import Namespace from "../sql/namespace.ts";
import type SchemeRegistry from "../schemes/SchemeRegistry.ts";
import Results from "../sql/results.ts";
import { execRouteOf } from "../sql/exec-runtime.ts";
import type { DispatchResult } from "../loop/Dispatcher.ts";
import type { PlurnkSchemeContext } from "../schemes/scheme-types.ts";

const HOST_EXEC_SET: ReadonlySet<string> = new Set(HOST_EXEC_RUNTIMES);
const PLURNK_ADMIN_TOOLS: ReadonlySet<string> = new Set([
    "env",
    "mcp",
    "members",
    "personas",
    "skills",
    "storage",
]);

interface SessionCapabilityRow {
    readonly id: number;
    readonly workspace_id: number;
    readonly name: string;
    readonly origin: string;
    readonly provider_identity: string;
    readonly capability_scope: string | null;
}

export interface EffectiveSessionCapability {
    readonly sessionId: number;
    readonly sessionName: string;
    readonly scope: SessionCapabilityScope;
}

// {§session-capability-scope} — authoritative VM capability evaluator for session dispatch, delegation, and tool visibility.
export default class SessionCapabilities {
    static async readSession(
        db: Db,
        sessionId: number,
    ): Promise<{ readonly id: number; readonly workspaceId: number; readonly name: string; readonly origin: string; readonly scope: SessionCapabilityScope } | null> {
        const row = await db.session_capability_by_id.get<SessionCapabilityRow>({ id: sessionId });
        if (row === undefined) return null;
        return {
            id: row.id,
            workspaceId: row.workspace_id,
            name: row.name,
            origin: row.origin,
            scope: parseStoredSessionCapabilityScope(row.capability_scope),
        };
    }

    static async resolveEffective(
        db: Db,
        ctx: Pick<PlurnkSchemeContext, "sessionId" | "client">,
    ): Promise<EffectiveSessionCapability> {
        const targetSessionId = ctx.client?.contextSessionId ?? ctx.sessionId;
        const session = await SessionCapabilities.readSession(db, targetSessionId);
        const sessionScope = session?.scope ?? null;
        const clientScope = ctx.client?.capabilityScope === undefined ? null : ctx.client.capabilityScope;
        return {
            sessionId: targetSessionId,
            sessionName: session?.name ?? "",
            scope: intersectSessionCapabilityScopes(sessionScope, clientScope),
        };
    }

    static invalidScopeFailure(
        operation: string,
        malformedScopes: readonly string[],
    ): DispatchResult {
        return Results.failure(
            "session:capability",
            "capability-scope-invalid",
            400,
            `Invalid session capability scope(s): ${malformedScopes.join(", ")}.`,
            {},
            {
                operation,
                malformedScopes: [...malformedScopes],
                recovery: 'Use workspace capability tokens: "acp", "files:read", "files:write", "entries:read", "entries:write", "schedule:read", "schedule:write", "exec[:sh|js|python3]", "mcp[:<server>[:<tool>]]", "net[:read]", or [].',
                stage: "dispatch",
                retryable: false,
            },
        );
    }

    static insufficientScopeFailure(
        detail: string,
        requiredScope: string,
        sessionScope: SessionCapabilityScope,
        extra: Readonly<Record<string, unknown>> = {},
    ): DispatchResult {
        return Results.failure(
            "session:capability",
            "insufficient-scope",
            403,
            detail,
            {},
            {
                requiredScope,
                ...(sessionScope === null ? {} : { sessionScopes: [...sessionScope] }),
                stage: "dispatch",
                retryable: false,
                ...extra,
            },
        );
    }

    static async resolveChildScope(args: {
        readonly db: Db;
        readonly op: "work" | "fork";
        readonly callerSessionId: number;
        readonly callerScope: SessionCapabilityScope;
        readonly requestedScopes?: readonly string[];
        readonly donorSessionId?: number;
    }): Promise<{ readonly ok: true; readonly scope: SessionCapabilityScope } | { readonly ok: false; readonly result: DispatchResult }> {
        const { db, op, callerSessionId, callerScope, requestedScopes, donorSessionId } = args;
        let ceiling = callerScope;
        if (donorSessionId !== undefined && donorSessionId !== callerSessionId) {
            const donor = await SessionCapabilities.readSession(db, donorSessionId);
            if (donor !== null) {
                if (!isSessionCapabilitySubset(donor.scope, callerScope)) {
                    return {
                        ok: false,
                        result: SessionCapabilities.insufficientScopeFailure(
                            `Donor session '${donor.name}' holds capabilities outside this session's capability envelope.`,
                            "acp",
                            callerScope,
                            { operation: op, session: donor.name },
                        ),
                    };
                }
                ceiling = intersectSessionCapabilityScopes(callerScope, donor.scope);
            }
        }
        if (requestedScopes === undefined) {
            return { ok: true, scope: ceiling };
        }
        const normalized = normalizeSessionCapabilityScope(requestedScopes);
        if (!normalized.ok) {
            return {
                ok: false,
                result: SessionCapabilities.invalidScopeFailure(op, normalized.malformedScopes),
            };
        }
        if (!isSessionCapabilitySubset(normalized.scope, ceiling)) {
            return {
                ok: false,
                result: SessionCapabilities.insufficientScopeFailure(
                    `Requested ${op} scopes exceed this session's capability envelope.`,
                    "acp",
                    ceiling,
                    { operation: op, requestedScopes: [...requestedScopes] },
                ),
            };
        }
        return { ok: true, scope: normalized.scope };
    }

    static async admitStatement(args: {
        readonly db: Db;
        readonly schemes: SchemeRegistry;
        readonly statement: PlurnkStatement;
        readonly ctx: PlurnkSchemeContext;
    }): Promise<DispatchResult | null> {
        const { db, schemes, statement, ctx } = args;
        if (TurnDisposition.is(statement)) return null;
        if (
            ctx.writer === "_plurnk" &&
            statement.op === "edit" &&
            statement.target?.kind === "url" &&
            (statement.target.scheme === "plurnk" || statement.target.scheme === "mcp")
        ) {
            return null;
        }

        const effective = await SessionCapabilities.resolveEffective(db, ctx);
        const { scope } = effective;
        // Fast path: unattenuated sessions still validate any explicit child `scopes` syntax on `work`/`fork`.
        if (scope === null) {
            if ((statement.op === "work" || statement.op === "fork") && statement.scopes !== undefined) {
                const normalized = normalizeSessionCapabilityScope(statement.scopes);
                if (!normalized.ok) {
                    return SessionCapabilities.invalidScopeFailure(statement.op, normalized.malformedScopes);
                }
            }
            return null;
        }

        if (isExecution(statement)) {
            const route = execRouteOf(statement);
            const tool = route.target?.raw ?? null;
            if (route.runtime === "plurnk") {
                if (tool === "question" || tool === "schedule") return null;
                return SessionCapabilities.insufficientScopeFailure(
                    `Tool 'plurnk.${tool ?? ""}' requires unattenuated workspace authority ('acp').`,
                    "acp",
                    scope,
                    { runtime: "plurnk", ...(tool === null ? {} : { target: tool }) },
                );
            }
            if (HOST_EXEC_SET.has(route.runtime)) {
                if (!sessionAllowsHostExec(scope, route.runtime)) {
                    return SessionCapabilities.insufficientScopeFailure(
                        `Runtime '${route.runtime}' requires capability scope 'exec:${route.runtime}'.`,
                        `exec:${route.runtime}`,
                        scope,
                        { runtime: route.runtime },
                    );
                }
                if (route.target !== null) {
                    const sourceDenial = await SessionCapabilities.admitTarget({
                        db,
                        schemes,
                        workspaceId: ctx.workspaceId,
                        effective,
                        op: "read",
                        target: route.target,
                        access: "read",
                    });
                    if (sourceDenial !== null) return sourceDenial;
                }
                return null;
            }
            const requiredMcpScope = tool === null ? `mcp:${route.runtime}` : `mcp:${route.runtime}:${tool}`;
            const allowed = tool === null
                ? sessionAllowsMcpServer(scope, route.runtime)
                : sessionAllowsMcpTool(scope, route.runtime, tool);
            if (!allowed) {
                return SessionCapabilities.insufficientScopeFailure(
                    `Tool '${route.runtime}${tool === null ? "" : `.${tool}`}' requires capability scope '${requiredMcpScope}'.`,
                    requiredMcpScope,
                    scope,
                    { runtime: route.runtime, ...(tool === null ? {} : { target: tool }) },
                );
            }
            return null;
        }

        if ("attachments" in statement && Array.isArray(statement.attachments)) {
            for (const rawAttachment of statement.attachments) {
                const parsedAttachment = parsePath(rawAttachment);
                const attachmentDenial = await SessionCapabilities.admitTarget({
                    db,
                    schemes,
                    workspaceId: ctx.workspaceId,
                    effective,
                    op: "read",
                    target: parsedAttachment,
                    access: "read",
                });
                if (attachmentDenial !== null) return attachmentDenial;
            }
        }

        if (statement.op === "work" || statement.op === "fork") {
            if (statement.target !== null) {
                const targetDenial = await SessionCapabilities.admitTarget({
                    db,
                    schemes,
                    workspaceId: ctx.workspaceId,
                    effective,
                    op: statement.op,
                    target: statement.target,
                    access: "write",
                });
                if (targetDenial !== null) return targetDenial;
            }
            let donorSessionId: number | undefined;
            if (statement.op === "fork" && statement.from !== undefined && statement.from !== null) {
                if (statement.from.kind === "url" && statement.from.scheme === "session" && statement.from.hostname !== null && statement.from.hostname.length > 0) {
                    const donor = await db.session_capability_by_name.get<SessionCapabilityRow>({
                        workspace_id: ctx.workspaceId,
                        name: statement.from.hostname,
                    });
                    if (donor !== undefined) {
                        donorSessionId = donor.id;
                    }
                }
            }
            const childCheck = await SessionCapabilities.resolveChildScope({
                db,
                op: statement.op,
                callerSessionId: effective.sessionId,
                callerScope: scope,
                ...(statement.scopes === undefined ? {} : { requestedScopes: statement.scopes }),
                ...(donorSessionId === undefined ? {} : { donorSessionId }),
            });
            return childCheck.ok ? null : childCheck.result;
        }

        if (statement.op === "copy") {
            const srcDenial = await SessionCapabilities.admitTarget({
                db,
                schemes,
                workspaceId: ctx.workspaceId,
                effective,
                op: "copy",
                target: statement.source.target,
                access: "read",
            });
            if (srcDenial !== null) return srcDenial;
            return SessionCapabilities.admitTarget({
                db,
                schemes,
                workspaceId: ctx.workspaceId,
                effective,
                op: "copy",
                target: statement.destination.target,
                access: "write",
            });
        }

        if (statement.op === "move") {
            const srcDenial = await SessionCapabilities.admitTarget({
                db,
                schemes,
                workspaceId: ctx.workspaceId,
                effective,
                op: "move",
                target: statement.source.target,
                access: "write",
            });
            if (srcDenial !== null) return srcDenial;
            return SessionCapabilities.admitTarget({
                db,
                schemes,
                workspaceId: ctx.workspaceId,
                effective,
                op: "move",
                target: statement.destination.target,
                access: "write",
            });
        }

        if (statement.op === "note" || statement.op === "bare") {
            return null;
        }

        const access: "read" | "write" =
            statement.op === "read" || statement.op === "find" ? "read" : "write";
        return SessionCapabilities.admitTarget({
            db,
            schemes,
            workspaceId: ctx.workspaceId,
            effective,
            op: statement.op,
            target: statement.target,
            access,
        });
    }

    static async admitTarget(args: {
        readonly db: Db;
        readonly schemes: SchemeRegistry;
        readonly workspaceId: number;
        readonly effective: EffectiveSessionCapability;
        readonly op: PlurnkOp;
        readonly target: ParsedPath | null;
        readonly access: "read" | "write";
    }): Promise<DispatchResult | null> {
        const { db, schemes, workspaceId, effective, op, target, access } = args;
        const { scope } = effective;
        if (scope === null || target === null) return null;

        if (target.kind === "url" && target.scheme === "workspace") {
            const required = access === "read" ? "entries:read" : "entries:write";
            if (!sessionAllowsEntries(scope, access)) {
                return SessionCapabilities.insufficientScopeFailure(
                    `Operation '${op}' on '${target.raw}' requires capability scope '${required}'.`,
                    required,
                    scope,
                    { operation: op, target: target.raw },
                );
            }
            return null;
        }

        if (target.kind === "local" || target.scheme === "file") {
            const required = access === "read" ? "files:read" : "files:write";
            if (!sessionAllowsFiles(scope, access)) {
                return SessionCapabilities.insufficientScopeFailure(
                    `Operation '${op}' on '${target.raw}' requires capability scope '${required}'.`,
                    required,
                    scope,
                    { operation: op, target: target.raw },
                );
            }
            if (access === "write") {
                const protectedDenial = await SessionCapabilities.#admitProtectedControlPlaneWrite({
                    db,
                    workspaceId,
                    op,
                    target,
                    scope,
                });
                if (protectedDenial !== null) return protectedDenial;
            }
            return null;
        }

        const scheme = target.scheme;
        if (scheme === null) return null;

        // Intrinsic session cognition & reply targets
        if (scheme === "log" || scheme === "ops" || scheme === "reasoning" || scheme === "note") {
            return null;
        }
        if (scheme === "message" || scheme === "acp") {
            return null;
        }
        if (scheme === "schedule") {
            if (
                op === "send" ||
                op === "done" ||
                op === "fail" ||
                access === "read" ||
                sessionAllowsSchedule(scope, "write")
            ) {
                return null;
            }
            return SessionCapabilities.insufficientScopeFailure(
                `Operation '${op}' on '${target.raw}' requires capability scope 'schedule:write'.`,
                "schedule:write",
                scope,
                { operation: op, target: target.raw },
            );
        }
        if (scheme === "plurnk" || scheme === "mcp" || scheme === "skill" || scheme === "persona") {
            if (access === "read") {
                // Direct `mcp:///servers/<alias>` definition reads are control-plane only.
                if (scheme === "mcp" && (target.pathname === "/servers" || target.pathname.startsWith("/servers/"))) {
                    return SessionCapabilities.insufficientScopeFailure(
                        `Operation '${op}' on '${target.raw}' requires unattenuated workspace authority ('acp').`,
                        "acp",
                        scope,
                        { operation: op, target: target.raw },
                    );
                }
                return null;
            }
            return SessionCapabilities.insufficientScopeFailure(
                `Operation '${op}' on '${target.raw}' requires unattenuated workspace authority ('acp').`,
                "acp",
                scope,
                { operation: op, target: target.raw },
            );
        }
        if (scheme === "env" || scheme === "storage") {
            return SessionCapabilities.insufficientScopeFailure(
                `Operation '${op}' on '${target.raw}' requires unattenuated workspace authority ('acp').`,
                "acp",
                scope,
                { operation: op, target: target.raw },
            );
        }
        if (scheme === "http" || scheme === "https") {
            const required = access === "read" ? "net:read" : "net";
            if (!sessionAllowsNet(scope, access)) {
                return SessionCapabilities.insufficientScopeFailure(
                    `Operation '${op}' on '${target.raw}' requires capability scope '${required}'.`,
                    required,
                    scope,
                    { operation: op, target: target.raw },
                );
            }
            return null;
        }
        if (scheme === "ws" || scheme === "wss") {
            if (!sessionAllowsNet(scope, "write")) {
                return SessionCapabilities.insufficientScopeFailure(
                    `Operation '${op}' on '${target.raw}' requires capability scope 'net'.`,
                    "net",
                    scope,
                    { operation: op, target: target.raw },
                );
            }
            return null;
        }
        if (scheme === "session") {
            const authority = target.hostname ?? "";
            if (authority === "" || authority === effective.sessionName) {
                return null;
            }
            if (PathSyntax.hasGlob(authority)) {
                return SessionCapabilities.insufficientScopeFailure(
                    `Wildcard cross-session access '${target.raw}' requires unattenuated workspace authority ('acp').`,
                    "acp",
                    scope,
                    { operation: op, target: target.raw },
                );
            }
            const other = await db.session_capability_by_name.get<SessionCapabilityRow>({
                workspace_id: workspaceId,
                name: authority,
            });
            if (other === undefined) {
                const pathname = target.pathname ?? "";
                if (pathname !== "" && pathname !== "/") {
                    return SessionCapabilities.insufficientScopeFailure(
                        `Operation '${op}' on '${target.raw}' requires unattenuated workspace authority ('acp') when session '${authority}' does not exist.`,
                        "acp",
                        scope,
                        { operation: op, target: target.raw, session: authority },
                    );
                }
                // Creating a brand-new child via `work`/`fork` or letting `Session.ts` report 404 on missing targets.
                return null;
            }
            const otherScope = parseStoredSessionCapabilityScope(other.capability_scope);
            if (other.origin === "_plurnk" || !isSessionCapabilitySubset(otherScope, scope)) {
                return SessionCapabilities.insufficientScopeFailure(
                    `Session '${authority}' holds capabilities outside this session's capability envelope.`,
                    "acp",
                    scope,
                    { operation: op, target: target.raw, session: authority },
                );
            }
            return null;
        }

        if (HOST_EXEC_SET.has(scheme)) {
            if (!sessionAllowsHostExec(scope, scheme)) {
                return SessionCapabilities.insufficientScopeFailure(
                    `Operation '${op}' on '${target.raw}' requires capability scope 'exec:${scheme}'.`,
                    `exec:${scheme}`,
                    scope,
                    { operation: op, target: target.raw },
                );
            }
            return null;
        }

        if (scheme === "exec") {
            const segments = target.pathname.split("/").filter((s) => s.length > 0);
            const runtime = segments[0];
            if (runtime === undefined || PathSyntax.hasGlob(runtime)) {
                return SessionCapabilities.insufficientScopeFailure(
                    `Operation '${op}' on '${target.raw}' requires unattenuated workspace authority ('acp').`,
                    "acp",
                    scope,
                    { operation: op, target: target.raw },
                );
            }
            if (HOST_EXEC_SET.has(runtime)) {
                if (!sessionAllowsHostExec(scope, runtime)) {
                    return SessionCapabilities.insufficientScopeFailure(
                        `Operation '${op}' on '${target.raw}' requires capability scope 'exec:${runtime}'.`,
                        `exec:${runtime}`,
                        scope,
                        { operation: op, target: target.raw },
                    );
                }
                return null;
            }
            if (runtime === "plurnk") {
                const streamId = segments[1];
                if (streamId !== undefined && !PathSyntax.hasGlob(streamId)) {
                    const permitted = await SessionCapabilities.#isPermittedStreamEntry(
                        db,
                        workspaceId,
                        `/${runtime}/${streamId}`,
                        effective,
                        runtime,
                    );
                    if (permitted) return null;
                }
                return SessionCapabilities.insufficientScopeFailure(
                    `Operation '${op}' on '${target.raw}' requires unattenuated workspace authority ('acp').`,
                    "acp",
                    scope,
                    { operation: op, target: target.raw },
                );
            }
            if (sessionAllowsMcpServer(scope, runtime)) {
                return null;
            }
            const streamId = segments[1];
            if (
                sessionAllowsAnyMcpToolOnServer(scope, runtime) &&
                streamId !== undefined &&
                segments.length === 2 &&
                !PathSyntax.hasGlob(streamId)
            ) {
                const permitted = await SessionCapabilities.#isPermittedStreamEntry(
                    db,
                    workspaceId,
                    `/${runtime}/${streamId}`,
                    effective,
                    runtime,
                );
                if (permitted) return null;
            }
            return SessionCapabilities.insufficientScopeFailure(
                `Operation '${op}' on '${target.raw}' requires capability scope 'mcp:${runtime}'.`,
                `mcp:${runtime}`,
                scope,
                { operation: op, target: target.raw },
            );
        }

        if (schemes.isRuntimeScheme(scheme, workspaceId)) {
            if (sessionAllowsMcpServer(scope, scheme)) {
                return null;
            }
            const segments = target.pathname.split("/").filter((s) => s.length > 0);
            const head = segments[0];
            if (
                sessionAllowsAnyMcpToolOnServer(scope, scheme) &&
                head !== undefined &&
                segments.length === 1 &&
                head !== "resources" &&
                head !== "prompts" &&
                head !== "skills" &&
                !PathSyntax.hasGlob(head)
            ) {
                const permitted = await SessionCapabilities.#isPermittedStreamEntry(
                    db,
                    workspaceId,
                    `/${scheme}/${head}`,
                    effective,
                    scheme,
                );
                if (permitted) return null;
            }
            return SessionCapabilities.insufficientScopeFailure(
                `Operation '${op}' on '${target.raw}' requires capability scope 'mcp:${scheme}'.`,
                `mcp:${scheme}`,
                scope,
                { operation: op, target: target.raw },
            );
        }

        // Dynamic external passive-stream schemes require network read access.
        if (!sessionAllowsNet(scope, access)) {
            const required = access === "read" ? "net:read" : "net";
            return SessionCapabilities.insufficientScopeFailure(
                `Operation '${op}' on '${target.raw}' requires capability scope '${required}'.`,
                required,
                scope,
                { operation: op, target: target.raw },
            );
        }
        return null;
    }

    static async #admitProtectedControlPlaneWrite(args: {
        readonly db: Db;
        readonly workspaceId: number;
        readonly op: PlurnkOp;
        readonly target: ParsedPath;
        readonly scope: Exclude<SessionCapabilityScope, null>;
    }): Promise<DispatchResult | null> {
        const { db, workspaceId, op, target, scope } = args;
        const spelling = FileAddress.pathname(target);
        const rawSpelling = typeof spelling === "string" ? spelling : target.raw;
        const ws = await db.envelope_get_workspace.get<{ project_root: string | null }>({ id: workspaceId });
        const root = ws?.project_root ?? null;
        const canonicalRel = typeof spelling === "string"
            ? (root === null ? spelling : Namespace.canonicalize(spelling, root))
            : null;
        let isProtected =
            isProtectedControlPlaneFilePath(rawSpelling) ||
            (canonicalRel !== null && isProtectedControlPlaneFilePath(canonicalRel));
        if (!isProtected && root !== null && canonicalRel !== null && !canonicalRel.startsWith("../")) {
            try {
                const realRoot = await realpath(root);
                const requested = join(root, canonicalRel);
                const physical = await realpath(requested).catch(() => FileSnapshot.prospectivePath(requested));
                const relPhysical = relative(realRoot, physical);
                if (!relPhysical.startsWith("..") && !isAbsolute(relPhysical)) {
                    isProtected = isProtectedControlPlaneFilePath(relPhysical);
                }
            } catch {
                // Unresolvable host root is rejected downstream by File.ts.
            }
        }
        if (!isProtected) return null;
        return SessionCapabilities.insufficientScopeFailure(
            `Operation '${op}' on control-plane path '${target.raw}' requires unattenuated workspace authority ('acp').`,
            "acp",
            scope,
            { operation: op, target: target.raw },
        );
    }

    static async #isPermittedStreamEntry(
        db: Db,
        workspaceId: number,
        execPathname: string,
        effective: EffectiveSessionCapability,
        runtime: string,
    ): Promise<boolean> {
        const row = await db.exec_stream_entry_attributes.get<{ attributes: string }>({
            workspace_id: workspaceId,
            pathname: execPathname,
        });
        if (row === undefined) return false;
        let attrs: unknown;
        try {
            attrs = JSON.parse(row.attributes);
        } catch {
            return false;
        }
        if (!isRecord(attrs)) return false;
        if (runtime === "plurnk") {
            return (
                attrs.question === 1 ||
                (attrs.target === "schedule" &&
                    (attrs.sessionId === effective.sessionId || sessionAllowsSchedule(effective.scope, "read")))
            );
        }
        if (typeof attrs.target === "string" && sessionAllowsMcpTool(effective.scope, runtime, attrs.target)) {
            return true;
        }
        return attrs.sessionId === effective.sessionId;
    }

    static isReferenceDocumentVisible(
        scope: SessionCapabilityScope,
        pathname: string,
        scheme?: string,
    ): boolean {
        if (scope === null || scope.includes("acp")) return true;
        if (scheme === "workspace") {
            return sessionAllowsEntries(scope, "read");
        }
        if (pathname === "/servers" || pathname.startsWith("/servers/")) {
            return false;
        }
        const segments = pathname.split("/").filter((s) => s.length > 0);
        if (segments.length === 0) return true;
        if (segments.length === 1) {
            const doc = segments[0] ?? "";
            const runtime = doc.endsWith(".md")
                ? doc.slice(0, -".md".length)
                : doc.endsWith(".json")
                    ? doc.slice(0, -".json".length)
                    : null;
            if (runtime === null || runtime === "plurnk" || runtime === "AGENTS" || runtime === "AGENTS.local") {
                return true;
            }
            if (HOST_EXEC_SET.has(runtime)) {
                return sessionAllowsHostExec(scope, runtime);
            }
            return sessionAllowsAnyMcpToolOnServer(scope, runtime);
        }
        const runtime = segments[0] ?? "";
        const leaf = segments[1] ?? "";
        const rawTool = leaf.endsWith(".json")
            ? leaf.slice(0, -".json".length)
            : leaf.endsWith(".md")
                ? leaf.slice(0, -".md".length)
                : null;
        if (rawTool === null) return true;
        let tool = rawTool;
        try {
            tool = decodeURIComponent(rawTool);
        } catch {
            tool = rawTool;
        }
        if (runtime === "plurnk") {
            if (PLURNK_ADMIN_TOOLS.has(tool)) {
                return scope.includes("acp");
            }
            if (HOST_EXEC_SET.has(tool)) {
                return sessionAllowsHostExec(scope, tool);
            }
            return true;
        }
        if (HOST_EXEC_SET.has(runtime)) {
            return sessionAllowsHostExec(scope, runtime);
        }
        return sessionAllowsMcpTool(scope, runtime, tool);
    }
}
