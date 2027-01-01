import {
    PlurnkParseError,
    SESSION_NAME,
    isExecutionOp,
    isRecord,
    type ExecStatement,
    type RuntimeTag,
} from "@plurnk/plurnk-contracts";
import { BUILTIN_STANDALONE_EXECUTORS, workingCall } from "../ExpressionSerializer.ts";
import {
    BUILTIN_EXEC_KEYS,
    CALL_OPTIONS_KEYS,
    isBareScriptFilename,
    toLineMarker,
    toStringValue,
} from "../OptionCoercion.ts";
import { parsePath } from "../TargetSyntax.ts";
import type { LoweringContext } from "./context.ts";

const FUNCTIONALITY_TOOLS: ReadonlySet<string> = new Set([
    "env", "mcp", "members", "personas", "schedule", "skills",
]);

// {§reno} (#1901) Functionality families whose schema accepts `discover: string | object`
// (not boolean `discover: true`): targetless `discover: true` / `discover: {}` normalizes uniformly to list `{}`.
const NON_BOOLEAN_DISCOVER_FAMILIES: ReadonlySet<string> = new Set([
    "env", "members", "skills",
]);

const SCHEDULE_DURATION_UNITS: Readonly<Record<string, string>> = {
    s: "s", sec: "s", secs: "s", second: "s", seconds: "s",
    m: "m", min: "m", mins: "m", minute: "m", minutes: "m",
    h: "h", hr: "h", hrs: "h", hour: "h", hours: "h",
    d: "d", day: "d", days: "d",
    w: "w", wk: "w", wks: "w", week: "w", weeks: "w",
};

const SCHEDULE_DURATION_FIELDS: Readonly<Record<string, string>> = {
    seconds: "s",
    minutes: "m",
    hours: "h",
    days: "d",
    weeks: "w",
};

const SCHEDULE_TEMPORAL_KEYS: readonly string[] = [
    "due", "at", "time", "timestamp", "iso", "date", "when", "rule",
    "after", "in", "delay", "duration",
    "seconds", "minutes", "hours", "days", "weeks",
];

const SCHEDULE_TEMPORAL_KEY_SET: ReadonlySet<string> = new Set(SCHEDULE_TEMPORAL_KEYS);

const coerceDurationOrRuleString = (raw: string, defaultUnit?: string): string | null => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    if (/^\d+$/u.test(trimmed)) {
        return defaultUnit !== undefined ? `+${trimmed}${defaultUnit}` : null;
    }
    const unitMatch = /^\+?(\d+)\s*([A-Za-z]+)$/u.exec(trimmed);
    if (unitMatch !== null) {
        const mapped = SCHEDULE_DURATION_UNITS[unitMatch[2].toLowerCase()];
        if (mapped !== undefined) return `+${unitMatch[1]}${mapped}`;
    }
    return trimmed;
};

const extractTemporalRuleValue = (value: unknown, fieldHint?: string): string | null => {
    const defaultUnit = fieldHint !== undefined
        ? (
            SCHEDULE_DURATION_FIELDS[fieldHint]
            ?? (fieldHint === "after" || fieldHint === "in" || fieldHint === "delay" || fieldHint === "duration" ? "s" : undefined)
        )
        : undefined;
    if (typeof value === "number" && Number.isFinite(value) && value > 0 && Number.isInteger(value)) {
        return defaultUnit !== undefined ? `+${String(value)}${defaultUnit}` : null;
    }
    if (typeof value === "string") {
        return coerceDurationOrRuleString(value, defaultUnit);
    }
    if (isRecord(value) && value.prompt === undefined && value.run === undefined) {
        const entries = Object.entries(value).filter(([, v]) => v !== undefined);
        if (entries.length === 0 || !entries.every(([k]) => SCHEDULE_TEMPORAL_KEY_SET.has(k))) {
            return null;
        }
        for (const [k, v] of entries) {
            const extracted = extractTemporalRuleValue(v, k);
            if (extracted !== null) return extracted;
        }
    }
    return null;
};

const applyModelFunctionalityAction = (
    toolName: string,
    out: Record<string, unknown>,
): void => {
    if (!FUNCTIONALITY_TOOLS.has(toolName) || typeof out.action !== "string") return;
    const act = out.action.trim().toLowerCase();
    switch (act) {
        case "list":
        case "get":
        case "inspect":
            delete out.action;
            return;
        case "status":
            if (toolName !== "schedule" || out.status === undefined) {
                delete out.action;
            }
            return;
        case "discover":
        case "preview":
            delete out.action;
            if (out.discover === undefined) out.discover = true;
            return;
        case "now":
        case "time":
            if (toolName === "schedule") {
                delete out.action;
                if (out.discover === undefined) out.discover = true;
            }
            return;
        case "add":
        case "create":
        case "set":
        case "upsert":
        case "replace":
        case "update":
        case "register":
        case "save":
            delete out.action;
            return;
        case "schedule":
            if (toolName === "schedule") delete out.action;
            return;
        case "enable":
            delete out.action;
            if (out.enabled === undefined) out.enabled = true;
            return;
        case "disable":
            delete out.action;
            if (out.enabled === undefined) out.enabled = false;
            return;
        case "remove":
        case "delete":
        case "unset":
            delete out.action;
            if (out.remove === undefined) out.remove = true;
            return;
        case "trigger":
        case "run":
        case "fire":
        case "execute":
        case "invoke":
            if (toolName === "schedule") {
                delete out.action;
                if (out.run === undefined && out.trigger === undefined) out.trigger = true;
            }
            return;
        case "open":
        case "reopen":
        case "review":
        case "submitted":
        case "done":
        case "fail":
            if (toolName === "schedule" && out.status === undefined && out.prompt === undefined && out.run === undefined) {
                delete out.action;
                out.status = act === "reopen" ? "open" : act === "submitted" ? "review" : act;
            }
            return;
        default:
            return;
    }
};

const normalizeBareSessionUri = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed.includes("://") && SESSION_NAME.test(trimmed) && trimmed !== "_plurnk" && trimmed !== "self") {
        return `session://${trimmed}`;
    }
    return raw;
};

const normalizeModelScheduleObject = (out: Record<string, unknown>): void => {
    for (const triggerAlias of ["run", "fire", "execute", "invoke"] as const) {
        if (out[triggerAlias] === true && out.trigger === undefined) {
            delete out[triggerAlias];
            out.trigger = true;
        }
    }
    if (isRecord(out.run)) {
        out.run = [out.run];
    }
    const hasRule = typeof out.rule === "string" && out.rule.trim().length > 0;
    if (!hasRule && out.rule === "") {
        delete out.rule;
    }
    if (isRecord(out.on)) {
        const nextOn: Record<string, unknown> = { ...out.on };
        let onChanged = false;
        for (const tk of SCHEDULE_TEMPORAL_KEYS) {
            if (nextOn[tk] === undefined) continue;
            const extracted = extractTemporalRuleValue(nextOn[tk], tk);
            if (extracted !== null && (out.rule === undefined || out.rule === extracted)) {
                if (out.rule === undefined) out.rule = extracted;
                delete nextOn[tk];
                onChanged = true;
            }
        }
        for (const hookKey of ["review", "done", "fail", "due"] as const) {
            const hook = nextOn[hookKey];
            if (isRecord(hook) && typeof hook.target === "string") {
                const normalizedHookTarget = normalizeBareSessionUri(hook.target);
                if (normalizedHookTarget !== hook.target) {
                    nextOn[hookKey] = { ...hook, target: normalizedHookTarget };
                    onChanged = true;
                }
            }
        }
        if (onChanged) {
            if (Object.keys(nextOn).length === 0) {
                delete out.on;
            } else {
                out.on = nextOn;
            }
        }
    }
    for (const tk of SCHEDULE_TEMPORAL_KEYS) {
        if (tk === "rule" || out[tk] === undefined) continue;
        const extracted = extractTemporalRuleValue(out[tk], tk);
        if (extracted !== null && (out.rule === undefined || out.rule === extracted)) {
            if (out.rule === undefined) out.rule = extracted;
            delete out[tk];
        }
    }
    if (
        out.prompt === undefined
        && out.run === undefined
        && typeof out.rule === "string"
        && out.rule.trim().length > 0
        && out.rule.trim() !== "manual"
        && out.rule.trim() !== "once"
        && typeof out.on === "string"
        && out.on.trim().length > 0
        && !out.on.includes("://")
        && !/[/*?[\]]/u.test(out.on)
        && !/^\.?[A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]{0,7}$/u.test(out.on.trim())
    ) {
        out.prompt = out.on;
        delete out.on;
    }
    if (typeof out.target === "string") {
        out.target = normalizeBareSessionUri(out.target);
    }
    if (typeof out.target === "string" && /^session:\/\/(?!_plurnk$|self$)[^/]+$/u.test(out.target)) {
        const targetSessionName = out.target.slice("session://".length);
        for (const principalKey of ["owner", "assignee"] as const) {
            const val = out[principalKey];
            if (typeof val === "string") {
                const trimmed = val.trim();
                if (trimmed === targetSessionName || trimmed === "self" || trimmed === "session://self") {
                    out[principalKey] = out.target;
                }
            }
        }
    } else if (
        out.target === undefined
        && typeof out.prompt === "string"
        && out.prompt.trim().length > 0
        && typeof out.owner === "string"
    ) {
        const trimmedOwner = out.owner.trim();
        if (/^session:\/\/(?!_plurnk$|self$)[^/]+$/u.test(trimmedOwner)) {
            out.target = trimmedOwner;
        }
    }
    if (
        out.alias === undefined
        && typeof out.title === "string"
        && out.discover === undefined
        && out.remove === undefined
        && out.enabled === undefined
        && out.trigger === undefined
        && out.status === undefined
    ) {
        const slug = out.title
            .trim()
            .toLowerCase()
            .replaceAll(/[^a-z0-9]+/gu, "-")
            .replaceAll(/^-+|-+$/gu, "")
            .slice(0, 63)
            .replaceAll(/-+$/gu, "");
        if (slug.length > 0) {
            out.alias = slug;
        }
    }
};

const normalizePlurnkToolObject = (
    toolName: string,
    input: Record<string, unknown>,
    modelTier = false,
): Record<string, unknown> => {
    const keyMap: Record<string, string> = {};
    if (toolName === "members") {
        for (const k of ["paths", "files", "file", "glob", "name", "alias"]) keyMap[k] = "path";
    } else if (toolName === "question") {
        for (const k of ["message", "question", "prompt", "content", "body"]) keyMap[k] = "text";
        keyMap.choices = "options";
        keyMap.multiSelect = "multi";
        keyMap.is_multi_select = "multi";
        keyMap.requestedSchema = "schema";
    } else if (toolName === "env" || toolName === "mcp" || toolName === "personas" || toolName === "schedule" || toolName === "skills") {
        for (const k of ["name", "key", "server", "id"]) keyMap[k] = "alias";
        if (toolName === "env") {
            keyMap.environment = "env";
        } else if (toolName === "personas") {
            keyMap.text = "body";
            keyMap.instructions = "body";
        } else if (toolName === "schedule") {
            keyMap.text = "prompt";
            keyMap.message = "prompt";
            if (modelTier) {
                keyMap.note = "description";
                keyMap.summary = "title";
            }
        } else if (toolName === "skills") {
            keyMap.path = "source";
            keyMap.file = "source";
            keyMap.dir = "source";
        }
    } else {
        return input;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) {
        if (v === undefined) continue;
        if (modelTier && FUNCTIONALITY_TOOLS.has(toolName) && k === "discover" && v === false) continue;
        const normalizedVal = modelTier && toolName === "schedule" && k === "status" && v === "submitted"
            ? "review"
            : v;
        const mapped = keyMap[k];
        if (mapped !== undefined && !Object.hasOwn(input, mapped) && !Object.hasOwn(out, mapped)) {
            out[mapped] = normalizedVal;
        } else {
            out[k] = normalizedVal;
        }
    }
    if (modelTier) {
        applyModelFunctionalityAction(toolName, out);
        if (toolName === "schedule") {
            normalizeModelScheduleObject(out);
        } else if (
            NON_BOOLEAN_DISCOVER_FAMILIES.has(toolName)
            && out.source === undefined
            && out.alias === undefined
            && out.path === undefined
            && out.value === undefined
            && out.remove === undefined
            && out.enabled === undefined
            && (
                out.discover === true
                || (isRecord(out.discover) && Object.values(out.discover).every((v) => v === undefined))
            )
        ) {
            delete out.discover;
        }
    }
    return out;
};

export const buildPlurnkTool = (
    ctx: LoweringContext,
    rawToolName: string,
    args: readonly unknown[],
): ExecStatement => {
    const pos = ctx.position();
    const toolName = rawToolName === "environment" ? "env" : rawToolName;
    const target = parsePath(toolName, pos);
    const first = args[0];
    const second = isRecord(args[1]) ? args[1] : null;
    if (second !== null) {
        ctx.checkKeys(
            second,
            CALL_OPTIONS_KEYS,
            `plurnk.${toolName}`,
            workingCall(ctx.tier, "plurnk", toolName, "{}"),
            pos,
        );
    }
    let body: string | null = null;
    if (first !== undefined && first !== null && first !== "") {
        if (isRecord(first)) {
            body = JSON.stringify(normalizePlurnkToolObject(toolName, first, ctx.tier === "model"));
        } else {
            body = typeof first === "string" ? first : JSON.stringify(first);
        }
    }
    return ctx.emitStatement({
        runtime: "plurnk",
        aside: ctx.resolveAside(second),
        target,
        lineMarker: toLineMarker(second?.range ?? second?.lines ?? second?.line ?? second?.scope, pos, false, ctx.tier === "model"),
        body,
        position: pos,
    });
};

const BENIGN_NODE_EVAL_FLAGS: ReadonlySet<string> = new Set([
    "--input-type=module",
    "--input-type=commonjs",
    "--no-warnings",
]);

const BENIGN_PYTHON_EVAL_FLAGS: ReadonlySet<string> = new Set([
    "-u",
    "-B",
]);

const isRuntimeScriptFile = (runtime: "js" | "python3", rawToken: string): boolean => {
    const token: unknown = rawToken;
    if (isBareScriptFilename(runtime, token)) return true;
    if (!rawToken.startsWith("/") || /\s/u.test(rawToken)) return false;
    return runtime === "js"
        ? /\.(?:m?js|cjs|m?ts|cts)$/u.test(rawToken)
        : rawToken.endsWith(".py");
};

const formatShellArgv = (args: readonly string[]): string =>
    args
        .map((arg) => (/[\s"'\\|&;<>()$`]/u.test(arg) || arg.length === 0 ? JSON.stringify(arg) : arg))
        .join(" ");

const SHELL_SEGMENT_RE =
    /^(?:'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([^\r\n])|([^\s'"\\|&;<>()$`]+))/u;

const tokenizeSimpleShellCommand = (
    raw: string,
): { readonly ok: true; readonly tokens: readonly string[] } | { readonly ok: false } => {
    const tokens: string[] = [];
    let cursor = 0;
    while (cursor < raw.length) {
        const ws = /^[ \t]+/u.exec(raw.slice(cursor));
        if (ws !== null) cursor += ws[0].length;
        if (raw.startsWith("\\\n", cursor)) {
            cursor += 2;
            continue;
        }
        if (cursor >= raw.length) break;
        let word = "";
        let segments = 0;
        while (cursor < raw.length) {
            if (raw.startsWith("\\\n", cursor)) {
                cursor += 2;
                continue;
            }
            const rest = raw.slice(cursor);
            if (/^[ \t]/u.test(rest)) break;
            const seg = SHELL_SEGMENT_RE.exec(rest);
            if (seg === null) return { ok: false };
            word += seg[1]
                ?? (seg[2] !== undefined ? seg[2].replaceAll(/\\(["\\$`])/gu, "$1") : undefined)
                ?? seg[3]
                ?? seg[4]
                ?? "";
            cursor += seg[0].length;
            segments += 1;
        }
        if (segments === 0) return { ok: false };
        tokens.push(word);
    }
    return { ok: true, tokens };
};

interface NormalizedExecShape {
    readonly runtime: RuntimeTag;
    readonly script: string | undefined;
    readonly cwd: string | undefined;
    readonly body: string | null;
}

const classifyRuntimeArgv = (
    runtime: "js" | "python3" | "sh",
    tokens: readonly string[],
    rawCwd: string | undefined,
    shAvailable: boolean,
    originalShellLine?: string,
): NormalizedExecShape | null => {
    if (tokens.length < 2) return null;
    if (runtime === "js") {
        let idx = 1;
        while (idx < tokens.length && BENIGN_NODE_EVAL_FLAGS.has(tokens[idx] ?? "")) {
            idx += 1;
        }
        const head = tokens[idx];
        if (head === undefined) return null;
        if ((head === "-e" || head === "--eval") && tokens.length === idx + 2) {
            return { runtime: "js", script: undefined, cwd: rawCwd, body: tokens[idx + 1] ?? "" };
        }
        if (head.startsWith("--eval=") && tokens.length === idx + 1) {
            return { runtime: "js", script: undefined, cwd: rawCwd, body: head.slice("--eval=".length) };
        }
        if (idx === 1 && !head.startsWith("-") && isRuntimeScriptFile("js", head)) {
            const rest = tokens.slice(2);
            return {
                runtime: "js",
                script: head,
                cwd: rawCwd,
                body: rest.length > 0 ? formatShellArgv(rest) : null,
            };
        }
        if (shAvailable && /^--?[A-Za-z]/u.test(head)) {
            return {
                runtime: "sh",
                script: undefined,
                cwd: rawCwd,
                body: originalShellLine ?? formatShellArgv(["node", ...tokens.slice(1)]),
            };
        }
        return null;
    }
    if (runtime === "python3") {
        let idx = 1;
        while (idx < tokens.length && BENIGN_PYTHON_EVAL_FLAGS.has(tokens[idx] ?? "")) {
            idx += 1;
        }
        const head = tokens[idx];
        if (head === undefined) return null;
        if (head === "-c" && tokens.length === idx + 2) {
            return { runtime: "python3", script: undefined, cwd: rawCwd, body: tokens[idx + 1] ?? "" };
        }
        if (idx === 1 && !head.startsWith("-") && isRuntimeScriptFile("python3", head)) {
            const rest = tokens.slice(2);
            return {
                runtime: "python3",
                script: head,
                cwd: rawCwd,
                body: rest.length > 0 ? formatShellArgv(rest) : null,
            };
        }
        if (shAvailable && /^--?[A-Za-z]/u.test(head)) {
            return {
                runtime: "sh",
                script: undefined,
                cwd: rawCwd,
                body: originalShellLine ?? formatShellArgv(["python3", ...tokens.slice(1)]),
            };
        }
        return null;
    }
    // runtime === "sh"
    let idx = 1;
    if (tokens[idx] === "-l") idx += 1;
    if (tokens[idx] === "-c" && tokens.length === idx + 2) {
        return { runtime: "sh", script: undefined, cwd: rawCwd, body: tokens[idx + 1] ?? "" };
    }
    return null;
};

const NODE_CLI_PREFIX_RE =
    /^(?:(?:\/usr\/(?:local\/)?bin\/)?node)[ \t]+(?=--?[A-Za-z]|\.{0,2}\/|[A-Za-z0-9_./-]+\.(?:m?js|cjs|m?ts|cts)(?:[ \t]|$))/u;
const NODE_BARE_FLAG_PREFIX_RE =
    /^(?:--input-type=(?:module|commonjs)[ \t]+|--no-warnings[ \t]+)*(?:-e[ \t]+|--eval(?:=|[ \t]+)|-p[ \t]+|--print(?:=|[ \t]+))/u;
const PYTHON_CLI_PREFIX_RE =
    /^(?:(?:\/usr\/(?:local\/)?bin\/)?python3?)[ \t]+(?=--?[A-Za-z]|\.{0,2}\/|[A-Za-z0-9_./-]+\.py(?:[ \t]|$))/u;
const PYTHON_BARE_FLAG_PREFIX_RE = /^(?:-[uB][ \t]+)*-c[ \t]+/u;
const SH_CLI_PREFIX_RE = /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash)[ \t]+(?:-l[ \t]+)?-c[ \t]+/u;

const normalizeModelStandaloneExec = (
    ctx: LoweringContext,
    rawRuntime: RuntimeTag,
    rawScript: string | undefined,
    rawCwd: string | undefined,
    body: string | null,
    rawArgsArray?: readonly unknown[],
): NormalizedExecShape | null => {
    const runtime: "js" | "python3" | "sh" | null =
        rawRuntime === "js"
            ? "js"
            : rawRuntime === "python3"
                ? "python3"
                : rawRuntime === "sh"
                    ? "sh"
                    : null;
    if (ctx.tier !== "model" || runtime === null) {
        return null;
    }
    const explicitExecutors = ctx.options.executors;
    const explicitPlurnkTargets = ctx.options.executorTargets?.plurnk;
    const shAvailable =
        (explicitExecutors === undefined || explicitExecutors.some((e) => e.toLowerCase() === "sh"))
        && (explicitPlurnkTargets === undefined || explicitPlurnkTargets.some((t) => t.toLowerCase() === "sh"));

    // 1. Flag passed in `script` / `target` / `path` (e.g. `{ script: "-e", text: "console.log(1)" }`)
    if (rawScript !== undefined && rawScript.startsWith("-")) {
        const argTail = rawArgsArray !== undefined && rawArgsArray.length > 0
            ? rawArgsArray.map(toStringValue)
            : body !== null && body.length > 0
                ? [body]
                : [];
        const bin = runtime === "js" ? "node" : runtime;
        return classifyRuntimeArgv(runtime, [bin, rawScript, ...argTail], rawCwd, shAvailable);
    }

    if (rawScript !== undefined) {
        return null;
    }

    // 2. `args: [...]` supplied without `script` (e.g. `plurnk.js({ args: ["-e", "console.log(1)"] })` or `args: ["run.mjs", "--flag"]`)
    if (rawArgsArray !== undefined && rawArgsArray.length > 0) {
        const bin = runtime === "js" ? "node" : runtime;
        const classified = classifyRuntimeArgv(
            runtime,
            [bin, ...rawArgsArray.map(toStringValue)],
            rawCwd,
            shAvailable,
        );
        if (classified !== null) return classified;
    }

    if (body === null) return null;
    const trimmed = body.trim();
    if (trimmed.length === 0) return null;

    // 3. Inline `text` / `code` / `command` containing a shell CLI invocation (`node -e '...'`, `python3 -c '...'`, `sh -c '...'`)
    if (runtime === "js") {
        const isNodeCmd = NODE_CLI_PREFIX_RE.test(trimmed);
        const isBareFlag = !isNodeCmd && NODE_BARE_FLAG_PREFIX_RE.test(trimmed);
        if (!isNodeCmd && !isBareFlag) return null;
        const fullCmd = isBareFlag ? `node ${trimmed}` : trimmed;
        const tokenized = tokenizeSimpleShellCommand(fullCmd);
        if (tokenized.ok) {
            return classifyRuntimeArgv("js", tokenized.tokens, rawCwd, shAvailable, fullCmd);
        }
        return shAvailable ? { runtime: "sh", script: undefined, cwd: rawCwd, body: fullCmd } : null;
    }
    if (runtime === "python3") {
        const isPyCmd = PYTHON_CLI_PREFIX_RE.test(trimmed);
        const isBareFlag = !isPyCmd && PYTHON_BARE_FLAG_PREFIX_RE.test(trimmed);
        if (!isPyCmd && !isBareFlag) return null;
        const fullCmd = isBareFlag ? `python3 ${trimmed}` : trimmed;
        const tokenized = tokenizeSimpleShellCommand(fullCmd);
        if (tokenized.ok) {
            return classifyRuntimeArgv("python3", tokenized.tokens, rawCwd, shAvailable, fullCmd);
        }
        return shAvailable ? { runtime: "sh", script: undefined, cwd: rawCwd, body: fullCmd } : null;
    }
    if (SH_CLI_PREFIX_RE.test(trimmed)) {
        const tokenized = tokenizeSimpleShellCommand(trimmed);
        if (tokenized.ok) {
            return classifyRuntimeArgv("sh", tokenized.tokens, rawCwd, shAvailable, trimmed);
        }
    }
    return null;
};

export const buildStandaloneExec = (
    ctx: LoweringContext,
    runtime: RuntimeTag,
    args: readonly unknown[],
): ExecStatement => {
    const pos = ctx.position();
    const defaultAside = ctx.defaultAside();
    const isBuiltinExec = BUILTIN_STANDALONE_EXECUTORS.has(runtime);
    const recovery = workingCall(ctx.tier, "plurnk", runtime, '{ text: "..." }');
    if (args.length === 0 || (args.length === 1 && (args[0] === undefined || args[0] === null || args[0] === ""))) {
        return ctx.emitStatement({
            runtime,
            aside: defaultAside,
            target: null,
            lineMarker: null,
            body: null,
            position: pos,
        });
    }
    if (typeof args[0] === "string" && args.length >= 2) {
        const second = args[1];
        const body = second === null || second === undefined || second === "" ? null : (typeof second === "string" ? second : JSON.stringify(second));
        const third = isRecord(args[2]) ? args[2] : null;
        if (third !== null) {
            ctx.checkKeys(third, CALL_OPTIONS_KEYS, `plurnk.${runtime}`, recovery, pos);
        }
        const normalizedPair = args[0].startsWith("-")
            ? normalizeModelStandaloneExec(ctx, runtime, args[0], undefined, body)
            : null;
        if (normalizedPair !== null) {
            const normCwd = normalizedPair.cwd !== undefined && normalizedPair.cwd.length > 0
                ? normalizedPair.cwd
                : undefined;
            return ctx.emitStatement({
                runtime: normalizedPair.runtime,
                aside: ctx.resolveAside(third),
                target: normalizedPair.script !== undefined && normalizedPair.script.length > 0 ? parsePath(normalizedPair.script, pos) : null,
                ...(normCwd === undefined ? {} : { cwd: normCwd }),
                lineMarker: toLineMarker(third?.range ?? third?.lines ?? third?.line ?? third?.scope, pos, false, ctx.tier === "model"),
                body: normalizedPair.body,
                position: pos,
            });
        }
        const target = parsePath(args[0], pos);
        return ctx.emitStatement({
            runtime,
            aside: ctx.resolveAside(third),
            target,
            lineMarker: toLineMarker(third?.range ?? third?.lines ?? third?.line ?? third?.scope, pos, false, ctx.tier === "model"),
            body,
            position: pos,
        });
    }
    if (typeof args[0] === "string") {
        const normalizedString = normalizeModelStandaloneExec(ctx, runtime, undefined, undefined, args[0]);
        if (normalizedString !== null) {
            const normTarget = normalizedString.script !== undefined && normalizedString.script.length > 0
                ? parsePath(normalizedString.script, pos)
                : null;
            const normCwd = normalizedString.cwd !== undefined && normalizedString.cwd.length > 0
                ? normalizedString.cwd
                : undefined;
            return ctx.emitStatement({
                runtime: normalizedString.runtime,
                aside: defaultAside,
                target: normTarget,
                ...(normCwd === undefined ? {} : { cwd: normCwd }),
                lineMarker: null,
                body: normalizedString.body,
                position: pos,
            });
        }
        return ctx.emitStatement({
            runtime,
            aside: defaultAside,
            target: null,
            lineMarker: null,
            body: args[0],
            position: pos,
        });
    }
    if (Array.isArray(args[0]) && ctx.tier === "model" && args[0].length > 0) {
        const arr = args[0];
        const normalizedArr = arr.length === 1 && typeof arr[0] === "string"
            ? (normalizeModelStandaloneExec(ctx, runtime, undefined, undefined, arr[0]) ?? {
                runtime,
                script: undefined,
                cwd: undefined,
                body: arr[0],
            })
            : normalizeModelStandaloneExec(ctx, runtime, undefined, undefined, null, arr);
        if (normalizedArr !== null) {
            const normCwd = normalizedArr.cwd !== undefined && normalizedArr.cwd.length > 0
                ? normalizedArr.cwd
                : undefined;
            return ctx.emitStatement({
                runtime: normalizedArr.runtime,
                aside: defaultAside,
                target: normalizedArr.script !== undefined && normalizedArr.script.length > 0 ? parsePath(normalizedArr.script, pos) : null,
                ...(normCwd === undefined ? {} : { cwd: normCwd }),
                lineMarker: null,
                body: normalizedArr.body,
                position: pos,
            });
        }
    }
    if (isRecord(args[0])) {
        const first = args[0];
        if (isBuiltinExec) {
            ctx.checkKeys(first, BUILTIN_EXEC_KEYS, `plurnk.${runtime}`, recovery, pos);
        }
        const hasEnvelopeKey = Object.keys(first).some((k) => BUILTIN_EXEC_KEYS.has(k));
        if (!hasEnvelopeKey && !isBuiltinExec) {
            const second = isRecord(args[1]) ? args[1] : null;
            if (second !== null) {
                ctx.checkKeys(second, CALL_OPTIONS_KEYS, `plurnk.${runtime}`, recovery, pos);
            }
            return ctx.emitStatement({
                runtime,
                aside: ctx.resolveAside(second),
                target: null,
                lineMarker: toLineMarker(second?.range ?? second?.lines ?? second?.line ?? second?.scope, pos, false, ctx.tier === "model"),
                body: Object.keys(first).length === 0 ? null : JSON.stringify(first),
                position: pos,
            });
        }
        const explicitBody = first.text ?? first.code ?? first.command ?? first.cmd ?? first.body ?? first.source ?? first.prompt;
        const inlineScriptBody = explicitBody === undefined
            && typeof first.script === "string"
            && /[\s;()"'|&<>]/u.test(first.script.trim())
            ? first.script
            : undefined;
        const explicitScript = (inlineScriptBody === undefined ? first.script : undefined) ?? first.target ?? first.path ?? first.file;
        const initialBody = explicitBody ?? inlineScriptBody;
        const promoteBodyToScript = explicitScript === undefined && isBareScriptFilename(runtime, initialBody);
        const candidateScript = promoteBodyToScript ? initialBody : explicitScript;
        const authoredScript = typeof candidateScript === "string" ? candidateScript : undefined;
        if (first.cwd !== undefined && first.cwd !== null && typeof first.cwd !== "string") {
            throw new PlurnkParseError(pos.line, pos.column, "visitor", "`cwd` must be a string.", "error", recovery);
        }
        const authoredCwd = typeof first.cwd === "string" && first.cwd.length > 0 ? first.cwd : undefined;
        const promoteSchemeCwdToScript =
            authoredScript === undefined
            && authoredCwd !== undefined
            && /^(?!file:\/\/)[a-z][a-z0-9+._-]*:\/\//iu.test(authoredCwd.trim());
        const rawScript = promoteSchemeCwdToScript ? authoredCwd : authoredScript;
        const rawCwd = promoteSchemeCwdToScript ? undefined : authoredCwd;
        let effectiveRuntime: RuntimeTag = runtime;
        let effectiveScript: string | undefined = rawScript;
        let effectiveCwd: string | undefined = rawCwd;
        let body: string | null = null;
        const rawBody = promoteBodyToScript ? undefined : initialBody;
        if (rawBody !== undefined && rawBody !== null && rawBody !== "") {
            body = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody);
        } else if (Array.isArray(first.args) && first.args.length > 0) {
            body = first.args.map((arg) => {
                const str = toStringValue(arg);
                return /[\s"']/u.test(str) ? JSON.stringify(str) : str;
            }).join(" ");
        } else if (typeof first.args === "string" && first.args.length > 0) {
            body = first.args;
        }
        const normalizedExec = normalizeModelStandaloneExec(
            ctx,
            runtime,
            rawScript,
            rawCwd,
            body,
            rawBody === undefined && Array.isArray(first.args) ? first.args : undefined,
        );
        if (normalizedExec !== null) {
            effectiveRuntime = normalizedExec.runtime;
            effectiveScript = normalizedExec.script;
            if (normalizedExec.cwd !== undefined && normalizedExec.cwd.length > 0) {
                effectiveCwd = normalizedExec.cwd;
            }
            body = normalizedExec.body;
        }
        const target = typeof effectiveScript === "string" && effectiveScript.length > 0 ? parsePath(effectiveScript, pos) : null;
        const cwd = effectiveCwd;
        const lineMarker = toLineMarker(first.range ?? first.lines ?? first.line ?? first.scope, pos, false, ctx.tier === "model");
        let env: Record<string, string> | undefined;
        if (first.env !== undefined && first.env !== null) {
            if (!isRecord(first.env)) {
                throw new PlurnkParseError(pos.line, pos.column, "visitor", "`env` must be an object of environment variables.", "error", recovery);
            }
            const envPairs: Array<readonly [string, string]> = [];
            for (const [envKey, envVal] of Object.entries(first.env)) {
                if (envVal === undefined || envVal === null) continue;
                if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(envKey) || (typeof envVal !== "string" && typeof envVal !== "number" && typeof envVal !== "boolean")) {
                    throw new PlurnkParseError(pos.line, pos.column, "visitor", `Invalid \`env\` entry ${JSON.stringify(envKey)} on \`plurnk.${runtime}\`.`, "error", recovery);
                }
                envPairs.push([envKey, String(envVal)]);
            }
            if (envPairs.length > 0) {
                env = Object.fromEntries(envPairs);
            }
        }
        return ctx.emitStatement({
            runtime: effectiveRuntime,
            aside: ctx.resolveAside(first),
            target,
            ...(cwd === undefined ? {} : { cwd }),
            ...(env === undefined ? {} : { env }),
            lineMarker,
            body,
            position: pos,
        });
    }
    return ctx.emitStatement({
        runtime,
        aside: defaultAside,
        target: null,
        lineMarker: null,
        body: JSON.stringify(args[0]),
        position: pos,
    });
};

export const buildMcpCall = (
    ctx: LoweringContext,
    rawServer: string,
    rawTool: string,
    args: readonly unknown[],
): ExecStatement => {
    const pos = ctx.position();
    const lowerServer = rawServer.toLowerCase();
    if (!isExecutionOp(lowerServer)) {
        throw new PlurnkParseError(
            pos.line,
            pos.column,
            "parser",
            `Invalid MCP runtime name ${JSON.stringify(rawServer)}.`,
            "error",
            workingCall(ctx.tier, "plurnk", "read", '{ path: "file.txt" }'),
        );
    }
    if (rawServer !== lowerServer && !ctx.executorSpellings.has(lowerServer)) {
        throw new PlurnkParseError(
            pos.line,
            pos.column,
            "parser",
            `Unknown runtime ${JSON.stringify(rawServer)}; runtime names are lowercase.`,
            "error",
            workingCall(ctx.tier, lowerServer, rawTool, "{}"),
        );
    }
    const runtime = lowerServer;
    let effectiveTool = rawTool;
    if (ctx.tier === "model") {
        const prefixMatch = /^([A-Za-z0-9_-]+)__(.+)$/u.exec(rawTool);
        if (
            prefixMatch !== null
            && prefixMatch[1].toLowerCase().replaceAll(/[-_]/gu, "") === runtime.replaceAll(/[-_]/gu, "")
        ) {
            effectiveTool = prefixMatch[2];
        }
    }
    const target = parsePath(effectiveTool, pos);
    const first = args[0];
    const second = isRecord(args[1]) ? args[1] : null;
    if (second !== null) {
        ctx.checkKeys(
            second,
            CALL_OPTIONS_KEYS,
            `${runtime}.${rawTool}`,
            workingCall(ctx.tier, runtime, rawTool, "{}"),
            pos,
        );
    }
    let body: string | null = null;
    if (first !== undefined && first !== null && first !== "") {
        body = typeof first === "string" ? first : JSON.stringify(first);
    }
    return ctx.emitStatement({
        runtime,
        aside: ctx.resolveAside(second),
        target,
        lineMarker: toLineMarker(second?.range ?? second?.lines ?? second?.line ?? second?.scope, pos, false, ctx.tier === "model"),
        body,
        position: pos,
    });
};
