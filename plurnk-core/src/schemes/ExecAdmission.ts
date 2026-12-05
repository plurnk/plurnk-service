// {§exec-target-routing} {§executor-discovery} {§executor-contract} {§operation-results}
// Execution runtime/tool admission, invocation shape validation, target routing, and tool-127 fall-through diagnostics.
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { errnoCode, type ExecStatement } from "@plurnk/plurnk-contracts";
import type { Executor, RuntimeInvocationDecl } from "@plurnk/plurnk-execs";
import { InvalidOperationResultError } from "@plurnk/plurnk-schemes";
import ErrorDetail from "../core/ErrorDetail.ts";
import type ExecutorRegistry from "../core/ExecutorRegistry.ts";
import type { RegistryEntry } from "../core/ExecutorRegistry.ts";
import type HostPaths from "../core/HostPaths.ts";
import Results, { type SchemeResult, type SchemeResultBase } from "../core/results.ts";
import type { PlurnkSchemeContext } from "../core/scheme-types.ts";
import ToolResources from "../core/ToolResources.ts";
import ExecScratch from "./ExecScratch.ts";

export type ExecAdmissionResult = SchemeResultBase & { body?: string; attrs?: object };

export const localPathFromTarget = (target: ExecStatement["target"]): string | null => {
    if (target === null) return null;
    if (target.kind === "local") return target.raw;
    if (target.kind === "url" && (target.scheme === null || target.scheme === "file")) {
        return target.pathname;
    }
    return null;
};

export const resourceSourceOf = (target: ExecStatement["target"]): string | null => {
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
        const recovery = availableTargets.length === 0 ? {}
            : exactTarget === null
                ? { recovery: registry.tools.map((tool) => ToolResources.expression(runtime, tool.invocation, tool.target)).join("\n\n") }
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
            `Remove the target and provide the ${invocation.body.role} in the body.`,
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
            "Provide either the body or target, not both.",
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
                    `Use a local or file:// ${targetDecl.role} target.`,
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
            `\`${execTarget.raw}\` is reference documentation the harness generated, not a program; ${runtime} cannot run it.`,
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
                `The execution scratch directory \`${scratch.directory}\` named by ${ExecScratch.KNOB} cannot be created or written (${unavailable}), so the ${runtime} source \`${execTarget.raw}\` cannot be realized.`,
                `The operator points ${ExecScratch.KNOB} at a writable absolute directory the ${runtime} executor can also read; meanwhile, target a program file the executor can reach, or pass inline source via \`mcp({ server: "plurnk", tool: "${runtime}", aside: "...", arguments: { text: "..." } })\`.`,
                { target: execTarget.raw, scratch: scratch.directory, configuration: ExecScratch.KNOB },
            );
        }
    }
    return { defaultCwd, target, resourceSource };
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
    },
): Promise<{ target: string | null; cwd: string | null } | ExecAdmissionResult> => {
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
    if (kind === "directory" && hasBody && cwd === defaultCwd) {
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
                : "The target must name an existing program resource.";
        return refuseExec(
            runtime,
            "target-not-found",
            `The ${runtime} program does not resolve as a script or a registered tool for this executor.`,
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
