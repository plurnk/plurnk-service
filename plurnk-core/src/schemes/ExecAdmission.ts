// {§exec-target-routing} {§executor-discovery} {§executor-contract} {§operation-results}
// Execution runtime/tool admission, invocation shape validation, target routing, and tool-127 fall-through diagnostics.
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { errnoCode, type ExecStatement } from "@plurnk/plurnk-contracts";
import type { Executor, RuntimeInvocationDecl } from "@plurnk/plurnk-execs";
import { Knob } from "@plurnk/plurnk-meta";
import { InvalidOperationResultError } from "@plurnk/plurnk-schemes";
import ErrorDetail from "../sql/ErrorDetail.ts";
import type ExecutorRegistry from "./ExecutorRegistry.ts";
import type { RegistryEntry } from "./ExecutorRegistry.ts";
import type HostPaths from "../config/HostPaths.ts";
import Results, { type SchemeResult, type SchemeResultBase } from "../sql/results.ts";
import type { PlurnkSchemeContext } from "./scheme-types.ts";
import ToolResources from "../teaching/ToolResources.ts";
import type ExecScratch from "./ExecScratch.ts";

export type ExecAdmissionResult = SchemeResultBase & { body?: string; attrs?: object };

const localPathFromTarget = (target: ExecStatement["target"]): string | null => {
    if (target === null) return null;
    if (target.kind === "local") return target.raw;
    if (target.kind === "url" && (target.scheme === null || target.scheme === "file")) {
        return target.pathname;
    }
    return null;
};

const resourceSourceOf = (target: ExecStatement["target"]): string | null => {
    if (target === null || target.kind !== "url") return null;
    if (target.scheme === null || target.scheme === "file") return null;
    return target.raw;
};

export const refuseExec = (
    runtime: string,
    code: string,
    detail: string,
    recovery: string | undefined,
    extensions: Readonly<Record<string, unknown>> = {},
): ExecAdmissionResult =>
    Results.failure(
        "scheme:exec",
        code,
        400,
        detail,
        {},
        { runtime, ...(recovery === undefined ? {} : { recovery }), retryable: false, ...extensions },
    );

export const admitRuntime = (
    executors: ExecutorRegistry,
    workspaceId: number,
    runtime: string,
): RegistryEntry | ExecAdmissionResult => {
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
};

const TARGET_DELIMITERS = ["__", "_", "-", "/", "."] as const;

const normalizeTargetToken = (value: string): string =>
    value.toLowerCase().replace(/[^a-z0-9]+/gu, "");

const hasDelimiterSuffix = (longer: string, shorter: string): boolean =>
    shorter.length > 0 && TARGET_DELIMITERS.some((sep) => longer.endsWith(`${sep}${shorter}`));

const findMatchingTargets = (
    requested: string,
    available: readonly string[],
    limit: number,
): string[] => {
    if (limit <= 0 || requested.length === 0 || available.length === 0) return [];
    const lowerReq = requested.toLowerCase();
    const normReq = normalizeTargetToken(requested);
    const scored: Array<{ readonly target: string; readonly rank: number }> = [];
    for (const target of available) {
        const lowerTarget = target.toLowerCase();
        const normTarget = normalizeTargetToken(target);
        let rank: number | null = null;
        if (lowerTarget === lowerReq || (normReq.length > 0 && normTarget === normReq)) {
            rank = 0;
        } else if (
            hasDelimiterSuffix(lowerTarget, lowerReq)
            || (lowerTarget.length >= 3 && hasDelimiterSuffix(lowerReq, lowerTarget))
        ) {
            rank = 1;
        } else if (
            (normReq.length >= 3 && normTarget.endsWith(normReq))
            || (normTarget.length >= 3 && normReq.endsWith(normTarget))
        ) {
            rank = 2;
        } else if (
            normReq.length >= 3
            && (normTarget.includes(normReq) || (normTarget.length >= 3 && normReq.includes(normTarget)))
        ) {
            rank = 3;
        }
        if (rank !== null) scored.push({ target, rank });
    }
    return scored
        .toSorted((a, b) => a.rank - b.rank || a.target.localeCompare(b.target))
        .slice(0, limit)
        .map((entry) => entry.target);
};

export const admitTool = (
    executors: ExecutorRegistry,
    workspaceId: number,
    resolved: RegistryEntry,
    runtime: string,
    exactTarget: string | null,
): RuntimeInvocationDecl | ExecAdmissionResult => {
    const registry = executors.toolRegistry(runtime, workspaceId);
    const registeredTool = registry?.tools.find((tool) => tool.target === exactTarget);
    if (registry !== null && registeredTool === undefined) {
        const availableTargets = registry.tools.map((tool) => tool.target);
        const matchingTargets = exactTarget === null
            ? []
            : findMatchingTargets(
                exactTarget,
                availableTargets,
                Knob.integer("PLURNK_SERVICE_MATCHING_TARGETS_MAX", 0),
            );
        const recovery = exactTarget === null && registry.tools.length > 0
            ? { recovery: ToolResources.expression(runtime, registry.tools[0].invocation, registry.tools[0].target) }
            : {};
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
                ...(matchingTargets.length === 0 ? {} : { matchingTargets }),
                ...recovery,
                retryable: false,
            },
        );
    }
    return registeredTool?.invocation ?? resolved.invocation;
};

export const checkInvocationShape = (
    invocation: RuntimeInvocationDecl,
    runtime: string,
    exactTarget: string | undefined,
    hasBody: boolean,
    hasTarget: boolean,
): ExecAdmissionResult | null => {
    const workingExpression = (): string => ToolResources.expression(runtime, invocation, exactTarget);
    if (invocation.body.required && !hasBody) {
        return refuseExec(
            runtime,
            "body-required",
            `Executable tool '${runtime}' requires a ${invocation.body.role} body.`,
            workingExpression(),
        );
    }
    if (invocation.target === undefined && hasTarget) {
        return refuseExec(
            runtime,
            "target-not-supported",
            `Executable tool '${runtime}' does not accept a target.`,
            undefined,
        );
    }
    if (invocation.target?.required === true && !hasTarget) {
        return refuseExec(
            runtime,
            "target-required",
            `Executable tool '${runtime}' requires a ${invocation.target.role} target.`,
            workingExpression(),
        );
    }
    if (!hasBody && !hasTarget) {
        return refuseExec(
            runtime,
            "input-required",
            `Executable tool '${runtime}' requires a body or target.`,
            workingExpression(),
        );
    }
    if (invocation.exclusive === true && hasBody && hasTarget) {
        return refuseExec(
            runtime,
            "input-conflict",
            `Executable tool '${runtime}' accepts its ${invocation.body.role} body and ${invocation.target?.role ?? "target"} target only as alternatives.`,
            undefined,
        );
    }
    return null;
};

export const routeExecTarget = async (
    core: PlurnkSchemeContext,
    sourceScratch: (hostPaths?: HostPaths) => ExecScratch,
    schemeName: string,
    args: {
        readonly runtime: string;
        readonly invocation: RuntimeInvocationDecl;
        readonly execTarget: ExecStatement["target"];
        readonly hasBody: boolean;
    },
): Promise<{ defaultCwd: string; target: string | null; resourceSource: string | null } | ExecAdmissionResult> => {
    const { runtime, invocation, execTarget, hasBody } = args;
    const workspaceRow = await core.db.envelope_get_workspace.get<{ project_root: string | null }>({ id: core.workspaceId });
    const projectRoot = workspaceRow?.project_root ?? null;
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
                return refuseExec(
                    runtime,
                    "target-kind-invalid",
                    `Executable tool '${runtime}' accepts only a local or file:// ${targetDecl.role} target.`,
                    undefined,
                    { target: execTarget.raw, targetKind: targetDecl.kind },
                );
            }
        }
    }

    if (
        resourceSource !== null
        && hasBody
        && execTarget?.kind === "url"
        && (
            (execTarget.scheme === runtime && !/^\/[0-9a-f]{8}(?:[/#]|$)/u.test(execTarget.pathname ?? ""))
            || (
                execTarget.scheme === schemeName
                && (execTarget.pathname ?? "").startsWith(`/${runtime}/`)
                && !new RegExp(`^/${RegExp.escape(runtime)}/[0-9a-f]{8}(?:[/#]|$)`, "u").test(execTarget.pathname ?? "")
            )
        )
    ) {
        resourceSource = null;
    }

    if (resourceSource !== null && execTarget?.kind === "url"
        && (execTarget.scheme === "plurnk" || execTarget.scheme === "mcp")) {
        return refuseExec(
            runtime,
            "target-is-documentation",
            `${execTarget.raw} is generated reference documentation, not an executable ${runtime} program.`,
            undefined,
            { target: execTarget.raw },
        );
    }

    if (resourceSource !== null && execTarget !== null) {
        const scratch = sourceScratch(core.hostPaths);
        const unavailable = await scratch.unavailable();
        if (unavailable !== null) {
            return refuseExec(
                runtime,
                "scratch-unavailable",
                `Execution scratch storage is unavailable; ${runtime} source '${execTarget.raw}' cannot be realized.`,
                `mcp({ server: "plurnk", tool: ${JSON.stringify(runtime)}, aside: "...", arguments: { text: "..." } })`,
                { target: execTarget.raw },
            );
        }
    }
    return { defaultCwd, target, resourceSource };
};

export const validateExplicitCwd = async (
    args: {
        readonly runtime: string;
        readonly exactTarget: string | undefined;
        readonly explicitCwd: string | null | undefined;
        readonly defaultCwd: string;
    },
): Promise<{ cwd: string } | ExecAdmissionResult> => {
    const { runtime, exactTarget, explicitCwd, defaultCwd } = args;
    if (typeof explicitCwd !== "string" || explicitCwd.length === 0) {
        return { cwd: defaultCwd };
    }
    const recoveryArgs = exactTarget !== undefined
        ? `{ script: ${JSON.stringify(exactTarget)}, cwd: "." }`
        : '{ cwd: ".", text: "..." }';
    const recovery = `mcp({ server: "plurnk", tool: ${JSON.stringify(runtime)}, aside: "...", arguments: ${recoveryArgs} })`;
    if (/[\r\n\0]/u.test(explicitCwd)) {
        return refuseExec(
            runtime,
            "cwd-not-found",
            `Working directory '${explicitCwd}' does not exist.`,
            recovery,
            { cwd: explicitCwd },
        );
    }
    const resolvedCwd = isAbsolute(explicitCwd) ? explicitCwd : resolve(defaultCwd, explicitCwd);
    try {
        const st = await stat(resolvedCwd);
        if (!st.isDirectory()) {
            return refuseExec(
                runtime,
                "cwd-not-a-directory",
                `Working directory '${explicitCwd}' is not a directory.`,
                recovery,
                { cwd: explicitCwd },
            );
        }
        return { cwd: resolvedCwd };
    } catch (cause) {
        const code = errnoCode(cause);
        if (code === "ENOENT" || code === "ENOTDIR" || code === "ENAMETOOLONG") {
            return refuseExec(
                runtime,
                "cwd-not-found",
                `Working directory '${explicitCwd}' does not exist.`,
                recovery,
                { cwd: explicitCwd },
            );
        }
        console.error(`Execution working directory classification failed for '${resolvedCwd}':`, cause);
        return Results.failure(
            "scheme:exec",
            "cwd-classification-failed",
            500,
            `Working directory '${explicitCwd}' could not be inspected: ${ErrorDetail.preview(cause)}`,
            {},
            { cwd: explicitCwd, stage: "cwd-classification" },
        );
    }
};

export const prepareInvocation = async (
    executor: Executor,
    args: {
        readonly runtime: string;
        readonly body: string;
        readonly target: string | null;
        readonly cwd: string | null;
        readonly env?: Readonly<Record<string, string>>;
    },
): Promise<{ cwd: string | null } | ExecAdmissionResult> => {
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
};

export const inspectScriptTarget = async (
    core: PlurnkSchemeContext,
    args: {
        readonly runtime: string;
        readonly target: string;
        readonly cwd: string | null;
        readonly defaultCwd: string;
        readonly hasBody: boolean;
        readonly explicitCwd?: boolean;
    },
): Promise<{ target: string | null; cwd: string | null } | ExecAdmissionResult> => {
    const { runtime, defaultCwd, hasBody, explicitCwd = false } = args;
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
    if (kind === "directory" && hasBody && !explicitCwd && cwd === defaultCwd) {
        cwd = inspected;
        target = null;
    } else if (kind === "directory") {
        return refuseExec(
            runtime,
            "target-not-a-program",
            `${runtime} target '${target}' is a directory, not a program.`,
            undefined,
            { target },
        );
    }
    if (kind === "missing") {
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
                : undefined;
        return refuseExec(
            runtime,
            "target-not-found",
            `No ${runtime} script or tool exists at '${target}'.`,
            recovery,
            { target, ...(ownerRuntimes.length === 0 ? {} : { toolRuntimes: ownerRuntimes }) },
        );
    }
    return { target, cwd };
};

export const namedToolFallThrough = (
    result: SchemeResult,
    runtime: string,
    body: string,
    core: PlurnkSchemeContext,
): SchemeResult => {
    const executors = core.executors;
    if (executors === undefined) return result;
    const program = body.trim().split(/\s+/u, 1)[0] ?? "";
    if (program.length === 0) return result;
    const owners = executors.availableRuntimes(core.workspaceId)
        .filter((tag) => tag !== runtime
            && executors.toolRegistry(tag, core.workspaceId)?.tools.some((tool) => tool.target === program) === true);
    if (owners.length === 0) return result;
    const owner = owners[0];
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
};
