import {
    PlurnkParseError,
    isRecord,
    type ParseAttempt,
    type ParseResult,
    type Position,
} from "@plurnk/plurnk-contracts";
import { parseCallStatements } from "./CallExpressionParser.ts";
import { BUILTIN_STANDALONE_EXECUTORS, propAccess, stringifyStatement, toMcpCall, type McpToolCallPayload } from "./ExpressionSerializer.ts";
import {
    CORE_OP_MAP,
    MODEL_PLURNK_EDIT_TOOLS,
    MODEL_PLURNK_INTROSPECTION_TOOLS,
    MODEL_PLURNK_SEARCH_TOOLS,
    MODEL_PLURNK_WRITE_TOOLS,
    PLURNK_RUNTIME_TOOLS,
    buildExecutorSpellings,
    isModelAsideKey,
    resolveModelExternalExecutor,
    trimShallowRecordKeys,
} from "./OptionCoercion.ts";
import {
    attemptVerbOf,
    createCallDispatcher,
    type ParseOptions,
} from "./StatementLowering.ts";

export { stringifyStatement, toMcpCall, type McpToolCallPayload, type ParseOptions };

export interface LowerToolCallOptions extends ParseOptions {
    readonly aside?: string | null;
    readonly tier?: "model" | "statements";
    readonly position?: Position;
}

const OUTER_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
    "server",
    "tool",
    "function",
    "arguments",
    "args",
    "params",
    "aside",
]);

const isOuterEnvelopeKey = (key: string): boolean =>
    OUTER_ENVELOPE_KEYS.has(key) || isModelAsideKey(key);

// {§parser-lowering} Shared lowering pipeline for wire mcp tool calls, /mcp calls, and statement source.
export const lowerToolCall = (
    service: string,
    tool: string,
    args?: unknown,
    options: LowerToolCallOptions = {},
): ParseResult => {
    let resolvedService = service;
    let resolvedTool = tool;
    if (options.tier === "model" && resolvedTool.trim().length === 0 && resolvedService.trim().length > 0) {
        const implicit = resolveImplicitTarget(resolvedService, options);
        if (implicit !== null) {
            resolvedService = implicit.server;
            resolvedTool = implicit.tool;
        }
    }
    const dispatcher = createCallDispatcher(options, options.tier ?? "statements");
    const position: Position = options.position ?? { line: 1, column: 0 };
    const normalizedArgs = options.tier === "model" && isRecord(args)
        ? trimShallowRecordKeys(args)
        : args;
    const callArgs = normalizedArgs === undefined ? [] : [normalizedArgs];
    const callText = `${resolvedService}${propAccess(resolvedTool)}(${args === undefined ? "" : JSON.stringify(args)})`;
    const attempt: ParseAttempt = {
        verb: attemptVerbOf(callText),
        text: callText,
    };
    const aside = typeof options.aside === "string" && options.aside.trim().length > 0
        ? options.aside.trim()
        : null;
    const items = dispatcher.lowerCalls(
        () => [{ chain: [resolvedService, resolvedTool], args: callArgs, position, ...(aside === null ? {} : { aside }) }],
        position,
        aside,
        attempt,
    );
    return { items };
};

const MCP_WORKING_FORM = 'mcp({ server: "plurnk", tool: "read", aside: "read file", arguments: { path: "file.txt" } })';

const DSML_BOUNDARY_RE = /^([^\r\n"]+)">\s*(<[｜|]+DSML[｜|]+\s*parameter\s+name="[\s\S]*)$/u;
const DSML_ASIDE_BOUNDARY_RE = /^([^\r\n<>]*?)(?:">\s*|(?:\s*<\/[｜|]+DSML[｜|]+\s*parameter>)?\s*)(<[｜|]+DSML[｜|]+\s*parameter\s+name="[\s\S]*)$/u;
const DSML_PARAM_OPEN_RE = /<[｜|]+DSML[｜|]+\s*parameter\s+name="([^"]+)"(?:\s+string="(true|false)")?>/gu;
const DSML_PARAM_CLOSE_RE = /\s*<\/[｜|]+DSML[｜|]+\s*parameter>\s*$/u;

const XML_TAG_GARBAGE_RE = /^(?:<\/(?:parameter|function|invoke|tool_call)>|<tool_call>|<parameter(?:=[A-Za-z0-9_-]+|\s+name=["'][^"']+["'][^>]*)>\s*$)/u;
const XML_TRAILING_CALL_SERVER_RE = /<tool_call>\s*<function=[^>]+>\s*<parameter=(server|tool|function)>\s*([A-Za-z0-9_.-]+)>?\s*$/u;
const XML_BOUNDARY_RE = /^([A-Za-z0-9_.-]+)(?:["']*>+\s*([\s\S]*)|(\s*<(?:parameter(?:=[A-Za-z0-9_-]+|\s+name=["'][^"']+["'][^>]*)>|\/(?:parameter|function|invoke|tool_call)>|tool_call>)[\s\S]*))$/u;
const XML_PARAM_OPEN_RE = /<parameter(?:=([A-Za-z0-9_-]+)|\s+name=["']([^"']+)["'](?:\s+string=["'](true|false)["'])?\s*)>/gu;
const XML_PARAM_CLOSE_RE = /\s*<\/parameter>\s*$/u;

const extractDsmlParameters = (
    raw: string,
    allowAsideBoundary = false,
): { readonly prefix: string; readonly params: ReadonlyArray<readonly [string, unknown]> } | null => {
    const match = (allowAsideBoundary ? DSML_ASIDE_BOUNDARY_RE : DSML_BOUNDARY_RE).exec(raw);
    if (match === null) return null;
    const prefix = match[1].trim();
    if (!allowAsideBoundary && prefix.length === 0) return null;
    const tail = match[2];
    const opens = [...tail.matchAll(DSML_PARAM_OPEN_RE)];
    if (opens.length === 0) return null;
    const params: Array<readonly [string, unknown]> = [];
    for (let i = 0; i < opens.length; i++) {
        const open = opens[i];
        const name = open[1].trim();
        const stringAttr = open[2];
        const valueStart = open.index + open[0].length;
        const valueEnd = i + 1 < opens.length ? opens[i + 1].index : tail.length;
        const rawVal = tail.slice(valueStart, valueEnd).replace(DSML_PARAM_CLOSE_RE, "");
        let parsedVal: unknown = rawVal;
        if (stringAttr === "false") {
            const trimmedVal = rawVal.trim();
            if (trimmedVal.length > 0) {
                try {
                    parsedVal = JSON.parse(trimmedVal);
                } catch {
                    parsedVal = rawVal;
                }
            }
        }
        if (name.length > 0) params.push([name, parsedVal]);
    }
    return params.length > 0 ? { prefix, params } : null;
};

const extractXmlInvokeParameters = (
    raw: string,
): { readonly prefix: string; readonly params: ReadonlyArray<readonly [string, unknown]> } | null => {
    const trimmed = raw.trim();
    const trailingCall = !/^[A-Za-z0-9_.-]+$/u.test(trimmed) ? XML_TRAILING_CALL_SERVER_RE.exec(trimmed) : null;
    const match = XML_BOUNDARY_RE.exec(trimmed);
    if (match === null) {
        if (trailingCall !== null && trailingCall[1] === "server") {
            return { prefix: trailingCall[2], params: [] };
        }
        return null;
    }
    const prefix = match[1].trim();
    if (prefix.length === 0) return null;
    const rawTail = match[2] ?? match[3] ?? "";
    const tail = rawTail.split(/<\/(?:function|invoke|tool_call)>|<tool_call>/u)[0] ?? "";
    const opens = [...tail.matchAll(XML_PARAM_OPEN_RE)];
    const params: Array<readonly [string, unknown]> = [];
    for (let i = 0; i < opens.length; i++) {
        const open = opens[i];
        const name = (open[1] ?? open[2] ?? "").trim();
        const stringAttr = open[3];
        const valueStart = open.index + open[0].length;
        const valueEnd = i + 1 < opens.length ? opens[i + 1].index : tail.length;
        const rawVal = tail.slice(valueStart, valueEnd).replace(XML_PARAM_CLOSE_RE, "");
        const trimmedVal = rawVal.trim();
        let parsedVal: unknown = (name === "tool" || name === "function" || name === "server")
            ? trimmedVal
            : rawVal.replace(/^\r?\n/u, "");
        if (
            stringAttr === "false"
            || (trimmedVal.startsWith("{") && trimmedVal.endsWith("}"))
            || (trimmedVal.startsWith("[") && trimmedVal.endsWith("]"))
        ) {
            if (trimmedVal.length > 0) {
                try {
                    parsedVal = JSON.parse(trimmedVal);
                } catch {
                    // retain string when non-JSON
                }
            }
        }
        if (name.length > 0) params.push([name, parsedVal]);
    }
    return { prefix, params };
};

const resolveImplicitTarget = (
    rawName: string,
    options: LowerToolCallOptions,
): { readonly server: string; readonly tool: string } | null => {
    const trimmed = rawName.trim().replace(/^([A-Za-z0-9_.-]+)["']*>+$/u, "$1");
    if (trimmed.length === 0) return null;
    const mcpPrefixed = /^mcp__([A-Za-z0-9_-]+)__(.+)$/u.exec(trimmed);
    if (mcpPrefixed !== null) {
        return { server: mcpPrefixed[1], tool: mcpPrefixed[2] };
    }
    const dotIdx = trimmed.indexOf(".");
    if (dotIdx > 0 && dotIdx < trimmed.length - 1) {
        return { server: trimmed.slice(0, dotIdx), tool: trimmed.slice(dotIdx + 1) };
    }
    const executorSpellings = buildExecutorSpellings(options.executors);
    const dblIdx = trimmed.indexOf("__");
    if (dblIdx > 0 && dblIdx < trimmed.length - 2) {
        const candidateServer = trimmed.slice(0, dblIdx);
        if (executorSpellings.has(candidateServer.toLowerCase())) {
            return { server: candidateServer, tool: trimmed.slice(dblIdx + 2) };
        }
        const matchedExternal = resolveModelExternalExecutor(candidateServer, options.executors);
        if (matchedExternal !== null) {
            return { server: matchedExternal, tool: trimmed.slice(dblIdx + 2) };
        }
    }
    const lower = trimmed.toLowerCase();
    const externalCollision = (options.executors ?? []).some((exec) => {
        const execLower = exec.toLowerCase();
        return execLower === lower && execLower !== "plurnk" && !BUILTIN_STANDALONE_EXECUTORS.has(execLower);
    }) || (
        options.executorTargets !== undefined
        && Object.keys(options.executorTargets).some((exec) => {
            const execLower = exec.toLowerCase();
            return execLower === lower && execLower !== "plurnk" && !BUILTIN_STANDALONE_EXECUTORS.has(execLower);
        })
    );
    if (externalCollision) return null;
    if (lower === "notes") {
        return { server: "notes", tool: "note" };
    }
    const mappedExec = executorSpellings.get(lower);
    if (
        CORE_OP_MAP.has(lower)
        || PLURNK_RUNTIME_TOOLS.has(lower)
        || MODEL_PLURNK_WRITE_TOOLS.has(lower)
        || MODEL_PLURNK_EDIT_TOOLS.has(lower)
        || MODEL_PLURNK_INTROSPECTION_TOOLS.has(lower)
        || MODEL_PLURNK_SEARCH_TOOLS.has(lower)
        || (mappedExec !== undefined && BUILTIN_STANDALONE_EXECUTORS.has(mappedExec))
    ) {
        return { server: "plurnk", tool: trimmed };
    }
    return null;
};

const wireAttemptOf = (call: { readonly name: string; readonly arguments: unknown }): ParseAttempt => {
    const rawArgs = typeof call.arguments === "string"
        ? call.arguments
        : call.arguments === undefined
            ? ""
            : JSON.stringify(call.arguments);
    const text = `${call.name}(${rawArgs})`;
    return { verb: attemptVerbOf(text), text };
};

const extractAsideXmlParameters = (
    raw: string,
): { readonly prefix: string; readonly params: ReadonlyArray<readonly [string, unknown]> } | null => {
    const match = /^(?:([^\r\n<>]*?)(?:["']*>+\s*|\s+))?(<parameter(?:=[A-Za-z0-9_-]+|\s+name=["'][^"']+["'][^>]*)>[\s\S]*)$/u.exec(raw.trim());
    if (match === null) return null;
    const extracted = extractXmlInvokeParameters(`aside\n${match[2]}`);
    if (extracted === null) return null;
    return { prefix: (match[1] ?? "").trim(), params: extracted.params };
};

export const lowerMcpCall = (
    call: { readonly name: string; readonly arguments: unknown },
    options: LowerToolCallOptions = {},
): ParseResult => {
    const position: Position = options.position ?? { line: 1, column: 0 };
    const attempt = wireAttemptOf(call);
    let rawOuter: unknown = call.arguments;
    if (typeof rawOuter === "string") {
        const trimmed = rawOuter.trim();
        if (trimmed.length === 0) {
            rawOuter = {};
        } else {
            try {
                rawOuter = JSON.parse(trimmed);
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                return {
                    items: [{
                        kind: "error",
                        attempt,
                        error: new PlurnkParseError(
                            position.line,
                            position.column,
                            "parser",
                            `Invalid JSON in \`${call.name}\` arguments: ${msg}`,
                            "error",
                            MCP_WORKING_FORM,
                            true,
                        ),
                    }],
                };
            }
        }
    }
    if (call.name.trim().toLowerCase() !== "mcp") {
        const recovered = resolveImplicitTarget(call.name, options);
        if (recovered === null) {
            return {
                items: [{
                    kind: "error",
                    attempt,
                    error: new PlurnkParseError(
                        position.line,
                        position.column,
                        "parser",
                        `Unknown wire tool \`${call.name}\`; expected \`mcp\`.`,
                        "error",
                        MCP_WORKING_FORM,
                        true,
                    ),
                }],
            };
        }
        const aside = isRecord(rawOuter) && typeof rawOuter.aside === "string" ? rawOuter.aside : null;
        let directArgs: unknown = rawOuter ?? {};
        if (isRecord(directArgs) && Object.hasOwn(directArgs, "aside")) {
            const copy = { ...directArgs };
            delete copy.aside;
            directArgs = copy;
        }
        const result = lowerToolCall(recovered.server, recovered.tool, directArgs, { ...options, tier: "model", aside, position });
        return {
            items: result.items.map((item) =>
                item.kind === "statement" ? { ...item, statement: { ...item.statement, position } } : item),
        };
    }
    if (!isRecord(rawOuter)) {
        return {
            items: [{
                kind: "error",
                attempt,
                error: new PlurnkParseError(
                    position.line,
                    position.column,
                    "parser",
                    "`mcp` arguments must be a JSON object with `server`, `tool`, `aside`, and `arguments`.",
                    "error",
                    MCP_WORKING_FORM,
                    true,
                ),
            }],
        };
    }
    const outer = trimShallowRecordKeys(rawOuter);
    const selfNamedPlurnkServer = outer.server === undefined
        && typeof outer.plurnk === "string"
        && outer.plurnk.trim().toLowerCase() === "plurnk";
    const rawServer = typeof outer.server === "string"
        ? outer.server
        : selfNamedPlurnkServer && typeof outer.plurnk === "string"
            ? outer.plurnk
            : "";
    const rawToolCandidate = typeof outer.tool === "string"
        ? outer.tool
        : typeof outer.function === "string"
            ? outer.function
            : "";
    const rawTool = XML_TAG_GARBAGE_RE.test(rawToolCandidate.trim()) ? "" : rawToolCandidate;
    let server = rawServer.trim();
    let tool = rawTool.trim();
    let recoveredEnvelopeArgs: unknown = undefined;
    let recoveredAside: string | null = null;
    const recoveredSiblings: Array<readonly [string, unknown]> = [];
    const applyInvokeParams = (params: ReadonlyArray<readonly [string, unknown]>): void => {
        for (const [k, v] of params) {
            if ((k === "tool" || k === "function") && typeof v === "string" && tool.length === 0) {
                tool = v.trim();
            } else if ((k === "arguments" || k === "args" || k === "params") && recoveredEnvelopeArgs === undefined) {
                recoveredEnvelopeArgs = v;
            } else if (isModelAsideKey(k) && typeof v === "string" && recoveredAside === null) {
                recoveredAside = v;
            } else if (!isOuterEnvelopeKey(k) && v !== undefined) {
                recoveredSiblings.push([k, v]);
            }
        }
    };
    const serverLeak = extractDsmlParameters(rawServer) ?? extractXmlInvokeParameters(rawServer);
    if (serverLeak !== null) {
        server = serverLeak.prefix;
        applyInvokeParams(serverLeak.params);
    }
    const toolInput = tool.length > 0 && serverLeak !== null && rawTool.length === 0 ? tool : rawTool;
    const toolLeak = extractDsmlParameters(toolInput) ?? extractXmlInvokeParameters(toolInput);
    if (toolLeak !== null) {
        tool = toolLeak.prefix;
        applyInvokeParams(toolLeak.params);
    }
    let outerAsideValue = typeof outer.aside === "string" ? outer.aside : "";
    if (outerAsideValue.length === 0) {
        for (const [k, v] of Object.entries(outer)) {
            if (k !== "aside" && isModelAsideKey(k) && typeof v === "string") {
                outerAsideValue = v;
                break;
            }
        }
    }
    const rawAsideStr = outerAsideValue;
    const asideLeak = rawAsideStr.length > 0 && !XML_TAG_GARBAGE_RE.test(rawAsideStr.trim())
        ? (extractDsmlParameters(rawAsideStr, true) ?? extractXmlInvokeParameters(rawAsideStr) ?? extractAsideXmlParameters(rawAsideStr))
        : null;
    if (asideLeak !== null) {
        applyInvokeParams(asideLeak.params);
    }
    if (server.length === 0 && tool.length > 0) {
        const implicit = resolveImplicitTarget(tool, options);
        if (implicit !== null) {
            server = implicit.server;
            tool = implicit.tool;
        }
    } else if (tool.length === 0 && server.length > 0) {
        const implicit = resolveImplicitTarget(server, options);
        if (implicit !== null) {
            server = implicit.server;
            tool = implicit.tool;
        }
    }
    if (server.length === 0 || tool.length === 0) {
        const outerKeys = Object.keys(outer).filter((k) => outer[k] !== undefined && !isModelAsideKey(k));
        if (
            server.length === 0
            && tool.length === 0
            && outerKeys.length === 1
            && outerKeys[0] === "text"
            && typeof outer.text === "string"
            && outer.text.trim().length > 0
        ) {
            const aside = outerAsideValue.length > 0 && !XML_TAG_GARBAGE_RE.test(outerAsideValue.trim())
                ? outerAsideValue
                : null;
            const result = lowerToolCall("plurnk", "note", { text: outer.text }, { ...options, tier: "model", aside, position });
            return {
                items: result.items.map((item) =>
                    item.kind === "statement" ? { ...item, statement: { ...item.statement, position } } : item),
            };
        }
        return {
            items: [{
                kind: "error",
                attempt,
                error: new PlurnkParseError(
                    position.line,
                    position.column,
                    "parser",
                    "`mcp` requires non-empty `server` and `tool` strings.",
                    "error",
                    MCP_WORKING_FORM,
                    true,
                ),
            }],
        };
    }
    let innerArgs: unknown = outer.arguments ?? outer.args ?? outer.params ?? recoveredEnvelopeArgs;
    if (typeof innerArgs === "string") {
        const trimmedInner = innerArgs.trim();
        if (
            (trimmedInner.startsWith("{") && trimmedInner.endsWith("}"))
            || (trimmedInner.startsWith("[") && trimmedInner.endsWith("]"))
        ) {
            try {
                innerArgs = JSON.parse(trimmedInner);
            } catch {
                // keep scalar string if non-JSON
            }
        }
    }
    const siblingEntries = [
        ...recoveredSiblings,
        ...Object.entries(outer).filter(([k, v]) => !isOuterEnvelopeKey(k) && !(selfNamedPlurnkServer && k === "plurnk") && v !== undefined),
    ];
    if (siblingEntries.length > 0) {
        const merged: Record<string, unknown> = isRecord(innerArgs) ? { ...innerArgs } : {};
        for (const [k, v] of siblingEntries) {
            if (!Object.hasOwn(merged, k)) merged[k] = v;
        }
        innerArgs = merged;
    }
    const rawOuterAside = asideLeak !== null
        ? (asideLeak.prefix.length > 0 ? asideLeak.prefix : null)
        : (outerAsideValue.length > 0 && !XML_TAG_GARBAGE_RE.test(outerAsideValue.trim())
            ? outerAsideValue
            : null);
    const aside = rawOuterAside ?? recoveredAside;
    const result = lowerToolCall(server, tool, innerArgs ?? {}, { ...options, tier: "model", aside, position });
    return {
        items: result.items.map((item) =>
            item.kind === "statement" ? { ...item, statement: { ...item.statement, position } } : item),
    };
};

export const parseStatements = (
    input: string,
    options: ParseOptions = {},
): ParseResult => {
    const trimmed = input.trim();
    if (trimmed.length === 0) return { items: [] };
    const dispatcher = createCallDispatcher(options, "statements");
    const position: Position = { line: 1, column: 0 };
    const attempt: ParseAttempt = {
        verb: attemptVerbOf(trimmed),
        text: trimmed,
    };
    const items = dispatcher.lowerCalls(
        () => parseCallStatements(input, position),
        position,
        null,
        attempt,
    );
    return { items };
};
