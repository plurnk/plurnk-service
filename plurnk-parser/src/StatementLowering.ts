import {
    INTERNAL_ROW_OPS,
    PlurnkParseError,
    isExecutionOp,
    isRecord,
    type ParseAttempt,
    type ParseItem,
    type PlurnkStatement,
    type Position,
    type RuntimeTag,
} from "@plurnk/plurnk-contracts";
import { BUILTIN_STANDALONE_EXECUTORS, workingCall } from "./ExpressionSerializer.ts";
import type { LoweringContext } from "./lower/context.ts";
import { buildEdit, buildKill, buildReadOrFind, buildTransfer } from "./lower/data-verbs.ts";
import { buildMcpCall, buildPlurnkTool, buildStandaloneExec } from "./lower/execution-calls.ts";
import {
    buildConclusion,
    buildDelegation,
    buildNote,
    buildSend,
    buildWait,
} from "./lower/session-and-control.ts";
import {
    COMMENTARY_ASIDE_KEYS,
    CORE_OP_MAP,
    MODEL_PLURNK_EDIT_TOOLS,
    MODEL_PLURNK_INTROSPECTION_TOOLS,
    MODEL_PLURNK_SEARCH_TOOLS,
    MODEL_PLURNK_WRITE_TOOLS,
    PLURNK_RUNTIME_TOOLS,
    assertAllowedKeys,
    attemptVerbOf,
    buildExecutorSpellings,
    isBareScriptFilename,
    resolveModelExternalExecutor,
    toMatcherBody,
    toStringValue,
    type ParseOptions,
    type ParsedCall,
} from "./OptionCoercion.ts";

const hasGlobMagic = (value: string): boolean => /[*?[\]{}]/u.test(value);

const LIST_PATH_PROBE_KEYS = [
    "path", "paths", "dir", "directory", "folder", "cwd", "root",
    "glob", "filePattern", "file_pattern", "pattern",
    "target", "targets", "uri", "resource", "resources",
    "file", "filePath", "file_path", "filepath",
] as const;

const TARGET_URI_PROBE_KEYS = [
    "path", "paths", "dir", "directory", "folder",
    "glob", "target", "targets", "uri", "resource", "resources",
    "file", "filePath", "file_path", "filepath",
] as const;

const extractCallTargetStrings = (args: readonly unknown[]): readonly string[] => {
    if (typeof args[0] === "string") {
        const trimmed = args[0].trim();
        return trimmed.length > 0 ? [trimmed] : [];
    }
    if (Array.isArray(args[0])) {
        if (args[0].length === 0) return [];
        const out: string[] = [];
        for (const item of args[0]) {
            if (typeof item !== "string" || item.trim().length === 0) return [];
            out.push(item.trim());
        }
        return out;
    }
    if (!isRecord(args[0])) return [];
    const rec = args[0];
    const out: string[] = [];
    for (const key of TARGET_URI_PROBE_KEYS) {
        const val = rec[key];
        if (val === undefined || val === null) continue;
        if (typeof val === "string") {
            const trimmed = val.trim();
            if (trimmed.length === 0) return [];
            out.push(trimmed);
        } else if (Array.isArray(val)) {
            if (val.length === 0) return [];
            for (const item of val) {
                if (typeof item !== "string" || item.trim().length === 0) return [];
                out.push(item.trim());
            }
        } else {
            return [];
        }
    }
    return out;
};

const matchesServerUri = (
    raw: string,
    schemes: ReadonlySet<string>,
    allowMcpDocPrefix: boolean,
): boolean => {
    const trimmed = raw.trim();
    const schemeMatch = /^([A-Za-z][A-Za-z0-9+._-]*):\/\//u.exec(trimmed);
    if (schemeMatch !== null && schemes.has(schemeMatch[1].toLowerCase())) {
        return true;
    }
    if (allowMcpDocPrefix) {
        const mcpDocMatch = /^mcp:\/\/\/([A-Za-z0-9_.-]+)(?:\.md|\/)/iu.exec(trimmed);
        if (mcpDocMatch !== null && schemes.has(mcpDocMatch[1].toLowerCase())) {
            return true;
        }
    }
    return false;
};

const lookupRegisteredTargets = (
    executorTargets: Readonly<Record<string, readonly string[]>> | undefined,
    serverName: string,
): readonly string[] | undefined => {
    if (executorTargets === undefined) return undefined;
    if (Object.hasOwn(executorTargets, serverName)) return executorTargets[serverName];
    const lower = serverName.toLowerCase();
    for (const [k, v] of Object.entries(executorTargets)) {
        if (k.toLowerCase() === lower) return v;
    }
    return undefined;
};

const hasNonEmptyListTarget = (args: readonly unknown[]): boolean => {
    if (typeof args[0] === "string" && args[0].trim().length > 0) return true;
    if (Array.isArray(args[0]) && args[0].length > 0) return true;
    if (!isRecord(args[0])) return false;
    const rec = args[0];
    return LIST_PATH_PROBE_KEYS.some((key) => {
        const val = rec[key];
        return (typeof val === "string" && val.trim().length > 0) || (Array.isArray(val) && val.length > 0);
    });
};

export { attemptVerbOf, type ParseOptions };

export interface CallDispatcher {
    readonly executorSpellings: ReadonlyMap<string, RuntimeTag>;
    readonly lowerCalls: (
        produceCalls: () => readonly ParsedCall[],
        chunkPosition: Position,
        defaultAside: string | null,
        attempt: ParseAttempt,
    ) => ParseItem[];
}

export const createCallDispatcher = (
    options: ParseOptions = {},
    tier: "model" | "statements" = "model",
): CallDispatcher => {
    const hasExplicitExecutors = options.executors !== undefined;
    const executorSpellings = buildExecutorSpellings(options.executors);

    let activePosition: Position = { line: 1, column: 0 };
    let activeDefaultAside: string | null = null;
    let activeChunkStatements: PlurnkStatement[] = [];
    let unwrappingNestedMcp = false;

    const ctx: LoweringContext = {
        tier,
        options,
        executorSpellings,
        position: () => activePosition,
        defaultAside: () => activeDefaultAside,
        emitStatement: <T extends PlurnkStatement>(statement: T): T => {
            const withAside: T = statement.aside === null && activeDefaultAside !== null
                ? { ...statement, aside: activeDefaultAside }
                : statement;
            activeChunkStatements.push(withAside);
            return withAside;
        },
        checkKeys: (obj, allowed, opLabel, recovery, pos) => {
            assertAllowedKeys(obj, allowed, opLabel, recovery, pos, tier === "model", activeDefaultAside !== null);
        },
        resolveAside: (argObj) => {
            if (argObj !== null && typeof argObj.aside === "string" && argObj.aside.trim().length > 0) {
                return argObj.aside.trim();
            }
            if (activeDefaultAside !== null) return activeDefaultAside;
            if (argObj !== null && tier === "model") {
                for (const key of COMMENTARY_ASIDE_KEYS) {
                    const val = argObj[key];
                    if (typeof val === "string" && val.trim().length > 0) {
                        return val.trim();
                    }
                }
            }
            return null;
        },
        resolveMatcher: (value, op, pos) => toMatcherBody(value, op, pos, tier === "model"),
        coerceBodyString: (value) => toStringValue(value),
        coerceArgString: (args, index) => toStringValue(args[index]),
    };

    const dispatchPlurnkTool = (prop: string, args: readonly unknown[]): void => {
        const lower = prop.toLowerCase();
        const explicitSingleExecutor = options.executors?.length === 1 && options.executors[0]?.toLowerCase() === lower;
        const coreOp = explicitSingleExecutor ? undefined : CORE_OP_MAP.get(lower);
        if (coreOp !== undefined) {
            switch (coreOp) {
                case "read":
                case "find":
                    buildReadOrFind(ctx, coreOp, args);
                    return;
                case "edit":
                    buildEdit(ctx, args);
                    return;
                case "copy":
                case "move":
                    buildTransfer(ctx, coreOp, args);
                    return;
                case "kill":
                    buildKill(ctx, args);
                    return;
                case "note":
                    buildNote(ctx, args);
                    return;
                case "work":
                case "fork":
                case "bare":
                    buildDelegation(ctx, coreOp, args);
                    return;
                case "send":
                    buildSend(ctx, args);
                    return;
                case "done":
                case "fail":
                    buildConclusion(ctx, coreOp, args);
                    return;
                case "wait":
                    buildWait(ctx, args);
                    return;
            }
        }
        if (tier === "model" && !explicitSingleExecutor && MODEL_PLURNK_WRITE_TOOLS.has(lower)) {
            buildEdit(ctx, args, true);
            return;
        }
        if (tier === "model" && !explicitSingleExecutor && MODEL_PLURNK_EDIT_TOOLS.has(lower)) {
            if (lower === "str_replace_editor" && isRecord(args[0]) && typeof args[0].command === "string") {
                const cmd = args[0].command.trim().toLowerCase();
                if (cmd === "view") {
                    const copy: Record<string, unknown> = { ...args[0] };
                    delete copy.command;
                    if (copy.view_range !== undefined && copy.range === undefined) {
                        copy.range = copy.view_range;
                    }
                    delete copy.view_range;
                    buildReadOrFind(ctx, "read", [copy, ...args.slice(1)]);
                    return;
                }
                if (cmd === "create" || cmd === "str_replace") {
                    const copy: Record<string, unknown> = { ...args[0] };
                    delete copy.command;
                    buildEdit(ctx, [copy, ...args.slice(1)], cmd === "create");
                    return;
                }
            }
            buildEdit(ctx, args, false);
            return;
        }
        if (
            tier === "model"
            && !explicitSingleExecutor
            && (
                MODEL_PLURNK_INTROSPECTION_TOOLS.has(lower)
                || (lower === "list" && !hasNonEmptyListTarget(args))
            )
        ) {
            const firstRec = isRecord(args[0]) ? args[0] : null;
            const aside = ctx.resolveAside(firstRec);
            const rawNamed = typeof args[0] === "string"
                ? args[0].trim()
                : firstRec !== null
                    ? [firstRec.tool, firstRec.name, firstRec.verb, firstRec.topic, firstRec.target]
                        .find((v): v is string => typeof v === "string" && v.trim().length > 0)
                        ?.trim()
                    : undefined;
            const rawServer = firstRec !== null && typeof firstRec.server === "string" && firstRec.server.trim().length > 0
                ? firstRec.server.trim().toLowerCase()
                : undefined;
            let docPath = "mcp:///plurnk.md";
            if (rawNamed !== undefined && rawNamed.length > 0) {
                const lowerNamed = rawNamed.toLowerCase();
                const mappedTool = (MODEL_PLURNK_WRITE_TOOLS.has(lowerNamed) || MODEL_PLURNK_EDIT_TOOLS.has(lowerNamed))
                    ? "edit"
                    : lowerNamed === "environment"
                        ? "env"
                        : (CORE_OP_MAP.get(lowerNamed)
                            ?? (PLURNK_RUNTIME_TOOLS.has(lowerNamed) ? lowerNamed : undefined)
                            ?? (executorSpellings.get(lowerNamed) !== undefined && BUILTIN_STANDALONE_EXECUTORS.has(executorSpellings.get(lowerNamed)!)
                                ? executorSpellings.get(lowerNamed)
                                : undefined));
                if (mappedTool !== undefined) {
                    docPath = `mcp:///plurnk/${mappedTool}.json`;
                } else if (
                    rawServer !== undefined
                    && rawServer !== "plurnk"
                ) {
                    const matchedServer = resolveModelExternalExecutor(rawServer, options.executors);
                    if (matchedServer !== null) {
                        const serverTargets = lookupRegisteredTargets(options.executorTargets, matchedServer);
                        if (serverTargets !== undefined && serverTargets.length === 0) {
                            const prevAside = activeDefaultAside;
                            if (prevAside === null && aside !== null) activeDefaultAside = aside;
                            try {
                                buildPlurnkTool(ctx, "mcp", [{ query: matchedServer }]);
                            } finally {
                                activeDefaultAside = prevAside;
                            }
                            return;
                        }
                        const matchedTool = serverTargets?.find((t) => t.toLowerCase() === lowerNamed) ?? rawNamed;
                        docPath = `mcp:///${matchedServer}/${matchedTool}.json`;
                    }
                }
            } else if (
                rawServer !== undefined
                && rawServer !== "plurnk"
            ) {
                const matchedServer = resolveModelExternalExecutor(rawServer, options.executors);
                if (matchedServer !== null) {
                    const serverTargets = lookupRegisteredTargets(options.executorTargets, matchedServer);
                    if (serverTargets !== undefined && serverTargets.length === 0) {
                        const prevAside = activeDefaultAside;
                        if (prevAside === null && aside !== null) activeDefaultAside = aside;
                        try {
                            buildPlurnkTool(ctx, "mcp", [{ query: matchedServer }]);
                        } finally {
                            activeDefaultAside = prevAside;
                        }
                        return;
                    }
                    docPath = `mcp:///${matchedServer}.md`;
                }
            }
            buildReadOrFind(ctx, "read", [{ path: docPath, ...(aside === null ? {} : { aside }) }]);
            return;
        }
        if (tier === "model" && !explicitSingleExecutor && MODEL_PLURNK_SEARCH_TOOLS.has(lower)) {
            if (lower === "glob") {
                if (args.length === 0 || args[0] === undefined || args[0] === null) {
                    buildReadOrFind(ctx, "find", [{ path: "**" }]);
                    return;
                }
                if (typeof args[0] === "string") {
                    buildReadOrFind(ctx, "find", [{ path: args[0].trim() || "**" }, ...args.slice(1)]);
                    return;
                }
                if (isRecord(args[0])) {
                    const rec: Record<string, unknown> = { ...args[0] };
                    const rawDir = rec.path ?? rec.dir ?? rec.directory ?? rec.folder ?? rec.cwd ?? rec.root ?? rec.target ?? rec.uri;
                    for (const k of ["dir", "directory", "folder", "cwd", "root"]) delete rec[k];
                    const patternAsGlob = typeof rec.pattern === "string" && !/^(?:\/|\$|~|&|\^)/u.test(rec.pattern.trim())
                        ? rec.pattern
                        : undefined;
                    const rawGlob = rec.glob ?? rec.filePattern ?? rec.file_pattern ?? patternAsGlob;
                    for (const k of ["glob", "filePattern", "file_pattern"]) delete rec[k];
                    if (patternAsGlob !== undefined) delete rec.pattern;
                    if (typeof rawDir === "string" && rawDir.trim().length > 0 && typeof rawGlob === "string" && rawGlob.trim().length > 0) {
                        const cleanDir = rawDir.trim().replace(/\/+$/u, "");
                        const cleanGlob = rawGlob.trim().replace(/^\.\/+/u, "");
                        rec.path = cleanDir === "" || cleanDir === "."
                            ? cleanGlob
                            : (!hasGlobMagic(cleanDir) && !cleanGlob.includes("://") ? `${cleanDir}/${cleanGlob}` : rawDir.trim());
                    } else if (typeof rawGlob === "string" && rawGlob.trim().length > 0) {
                        rec.path = rawGlob.trim();
                    } else if (typeof rawDir === "string") {
                        const cleanDir = rawDir.trim();
                        if (cleanDir === "" || cleanDir === "." || cleanDir === "./") {
                            rec.path = "**";
                        } else if (!hasGlobMagic(cleanDir) && !cleanDir.includes("://")) {
                            rec.path = `${cleanDir.replace(/\/+$/u, "")}/**`;
                        } else {
                            rec.path = cleanDir;
                        }
                    } else if (rec.paths === undefined && rec.targets === undefined && rec.resources === undefined) {
                        rec.path = "**";
                    }
                    buildReadOrFind(ctx, "find", [rec, ...args.slice(1)]);
                    return;
                }
            } else if (lower === "ls" || lower === "list_dir" || lower === "list") {
                const toListingPath = (rawDir: string, recursive: boolean): string => {
                    const wildcard = recursive ? "**" : "*";
                    const cleanDir = rawDir.trim();
                    if (cleanDir === "" || cleanDir === "." || cleanDir === "./") return wildcard;
                    if (hasGlobMagic(cleanDir)) return cleanDir;
                    if (/^(?:workspace|file):\/\/\/$/iu.test(cleanDir)) return `${cleanDir}${wildcard}`;
                    if (!cleanDir.includes("://") || /^(?:workspace|file):\/\/\//iu.test(cleanDir)) {
                        return `${cleanDir.replace(/\/+$/u, "")}/${wildcard}`;
                    }
                    return cleanDir;
                };
                if (args.length === 0 || args[0] === undefined || args[0] === null) {
                    buildReadOrFind(ctx, "find", [{ path: "*" }]);
                    return;
                }
                if (typeof args[0] === "string") {
                    const second = isRecord(args[1]) ? args[1] : null;
                    const recursive = second?.recursive === true;
                    buildReadOrFind(ctx, "find", [{ ...second, path: toListingPath(args[0], recursive) }]);
                    return;
                }
                if (isRecord(args[0])) {
                    const rec: Record<string, unknown> = { ...args[0] };
                    const recursive = rec.recursive === true;
                    const rawDir = rec.path ?? rec.dir ?? rec.directory ?? rec.folder ?? rec.cwd ?? rec.root ?? rec.glob ?? rec.target ?? rec.uri;
                    for (const k of ["dir", "directory", "folder", "cwd", "root", "glob"]) delete rec[k];
                    if (typeof rawDir === "string") {
                        rec.path = toListingPath(rawDir, recursive);
                    } else if (rec.paths === undefined && rec.targets === undefined && rec.resources === undefined) {
                        rec.path = recursive ? "**" : "*";
                    }
                    buildReadOrFind(ctx, "find", [rec, ...args.slice(1)]);
                    return;
                }
            } else if (lower === "grep" || lower === "search") {
                let rec: Record<string, unknown>;
                if (typeof args[0] === "string") {
                    const second = args[1];
                    rec = typeof second === "string"
                        ? { pattern: args[0], path: second }
                        : isRecord(second)
                            ? { ...second, pattern: second.pattern ?? args[0] }
                            : { path: "**", pattern: args[0] };
                } else if (isRecord(args[0])) {
                    rec = { ...args[0] };
                } else {
                    rec = { path: "**" };
                }
                const ignoreCase = rec.ignoreCase === true || rec.ignore_case === true || rec.case_insensitive === true || rec.caseInsensitive === true;
                for (const k of ["ignoreCase", "ignore_case", "case_insensitive", "caseInsensitive", "caseSensitive", "case_sensitive"]) delete rec[k];
                let rawNeedle = rec.pattern ?? rec.matcher ?? rec.query ?? rec.regex ?? rec.regexp ?? rec.needle ?? rec.search ?? rec.text;
                for (const k of ["regex", "regexp", "needle", "search", "text"]) delete rec[k];
                if (ignoreCase && typeof rawNeedle === "string" && rawNeedle.length > 0 && !/^(?:\/|\$|~|&|\^)/u.test(rawNeedle.trim())) {
                    const escaped = rawNeedle.replace(/(?<!\\)\//gu, "\\/");
                    try {
                        new RegExp(escaped, "i");
                        rawNeedle = `/${escaped}/i`;
                    } catch {
                        // preserve literal needle when non-regex
                    }
                }
                if (rawNeedle !== undefined) rec.pattern = rawNeedle;
                const rawInclude = rec.include ?? rec.glob ?? rec.filePattern ?? rec.file_pattern;
                for (const k of ["include", "glob", "filePattern", "file_pattern"]) delete rec[k];
                const rawDir = rec.path ?? rec.dir ?? rec.directory ?? rec.folder ?? rec.cwd ?? rec.root;
                for (const k of ["dir", "directory", "folder", "cwd", "root"]) delete rec[k];
                if (typeof rawDir === "string" && rawDir.trim().length > 0) {
                    const cleanDir = rawDir.trim();
                    if (typeof rawInclude === "string" && rawInclude.trim().length > 0 && !hasGlobMagic(cleanDir) && !cleanDir.includes("://")) {
                        const base = cleanDir === "." || cleanDir === "./" ? "" : `${cleanDir.replace(/\/+$/u, "")}/`;
                        const inc = rawInclude.trim().replace(/^\.\/+/u, "");
                        rec.path = `${base}${inc.includes("/") ? inc : `**/${inc}`}`;
                    } else if (cleanDir === "." || cleanDir === "./") {
                        rec.path = "**";
                    } else {
                        rec.path = cleanDir;
                    }
                } else if (typeof rawInclude === "string" && rawInclude.trim().length > 0) {
                    rec.path = rawInclude.trim();
                } else if (rec.paths === undefined && rec.targets === undefined && rec.resources === undefined) {
                    rec.path = "**";
                }
                buildReadOrFind(ctx, "find", [rec]);
                return;
            }
        }
        if (
            tier === "model"
            && !unwrappingNestedMcp
            && lower === "mcp"
            && isRecord(args[0])
        ) {
            const first = args[0];
            const nestedServer = typeof first.server === "string"
                ? first.server.trim()
                : typeof first.name === "string"
                    ? first.name.trim()
                    : typeof first.alias === "string"
                        ? first.alias.trim()
                        : "";
            const nestedTool = typeof first.tool === "string"
                ? first.tool.trim()
                : typeof first.function === "string"
                    ? first.function.trim()
                    : "";
            const hasMcpConfigKey = [
                "type", "command", "url", "authorization", "plurnkWorkspace",
                "plurnkSession", "enabled", "remove", "discover", "scope",
            ].some((key) => first[key] !== undefined);
            if (nestedServer.length > 0 && nestedTool.length > 0 && !hasMcpConfigKey) {
                const nestedAside = typeof first.aside === "string" && first.aside.trim().length > 0
                    ? first.aside.trim()
                    : null;
                const hasEnvelopeArgs = first.arguments === undefined
                    && (isRecord(first.args) || (typeof first.args === "string" && first.args.trim().startsWith("{")));
                let nestedArgs: unknown = first.arguments ?? (hasEnvelopeArgs ? first.args : undefined) ?? first.params;
                if (typeof nestedArgs === "string") {
                    const trimmedInner = nestedArgs.trim();
                    if (trimmedInner.startsWith("{") && trimmedInner.endsWith("}")) {
                        try {
                            nestedArgs = JSON.parse(trimmedInner);
                        } catch {
                            // keep scalar string if non-JSON
                        }
                    }
                }
                const envelopeKeys = new Set([
                    "server", "name", "alias", "tool", "function",
                    "arguments", "params", "aside",
                    ...(hasEnvelopeArgs ? ["args"] : []),
                ]);
                const extraEntries = Object.entries(first).filter(([k, v]) => !envelopeKeys.has(k) && v !== undefined);
                if (extraEntries.length > 0) {
                    const merged: Record<string, unknown> = isRecord(nestedArgs) ? { ...nestedArgs } : {};
                    for (const [k, v] of extraEntries) {
                        if (!Object.hasOwn(merged, k)) merged[k] = v;
                    }
                    nestedArgs = merged;
                }
                const prevAside = activeDefaultAside;
                if (prevAside === null && nestedAside !== null) activeDefaultAside = nestedAside;
                unwrappingNestedMcp = true;
                try {
                    dispatchCall({ chain: [nestedServer, nestedTool], args: [nestedArgs ?? {}], position: activePosition });
                } finally {
                    unwrappingNestedMcp = false;
                    activeDefaultAside = prevAside;
                }
                return;
            }
        }
        if (PLURNK_RUNTIME_TOOLS.has(lower) || (lower.includes("|") && lower.split("|").every((part) => PLURNK_RUNTIME_TOOLS.has(part)))) {
            buildPlurnkTool(ctx, lower, args);
            return;
        }
        if (lower === "plurnk") {
            if (typeof args[0] === "string" && args.length > 1) {
                buildPlurnkTool(ctx, args[0], args.slice(1));
                return;
            }
            if (isRecord(args[0])) {
                throw new PlurnkParseError(
                    activePosition.line,
                    activePosition.column,
                    "parser",
                    "Missing tool name on `plurnk`.",
                    "error",
                    workingCall(tier, "plurnk", "read", '{ path: "file.txt" }'),
                );
            }
            buildStandaloneExec(ctx, "plurnk", args);
            return;
        }
        const knownRuntime = executorSpellings.get(lower);
        if (knownRuntime !== undefined) {
            buildStandaloneExec(ctx, knownRuntime, args);
            return;
        }
        const hasPlurnkRuntime = options.executors?.some((executor) => executor.toLowerCase() === "plurnk") === true;
        if (hasPlurnkRuntime && !INTERNAL_ROW_OPS.has(lower)) {
            buildPlurnkTool(ctx, prop, args);
            return;
        }
        if (isExecutionOp(prop) && args.length > 0) {
            buildStandaloneExec(ctx, prop, args);
            return;
        }
        throw new PlurnkParseError(
            activePosition.line,
            activePosition.column,
            "parser",
            `Unknown tool \`plurnk.${prop}\`.`,
            "error",
            workingCall(tier, "plurnk", "read", '{ path: "file.txt" }'),
        );
    };

    const dispatchCall = (call: ParsedCall): void => {
        activePosition = call.position;
        const { chain, args } = call;
        if (chain.length === 1) {
            const head = chain[0];
            const lower = head.toLowerCase();
            if (lower === "plurnk") {
                if (typeof args[0] === "string" && args.length > 1) {
                    buildPlurnkTool(ctx, args[0], args.slice(1));
                    return;
                }
                buildStandaloneExec(ctx, "plurnk", args);
                return;
            }
            const knownRuntime = executorSpellings.get(lower);
            if (knownRuntime !== undefined) {
                buildStandaloneExec(ctx, knownRuntime, args);
                return;
            }
            if (
                tier === "model"
                && (
                    CORE_OP_MAP.has(lower)
                    || PLURNK_RUNTIME_TOOLS.has(lower)
                    || MODEL_PLURNK_WRITE_TOOLS.has(lower)
                    || MODEL_PLURNK_EDIT_TOOLS.has(lower)
                    || MODEL_PLURNK_INTROSPECTION_TOOLS.has(lower)
                    || MODEL_PLURNK_SEARCH_TOOLS.has(lower)
                )
            ) {
                dispatchPlurnkTool(lower, args);
                return;
            }
            if (!hasExplicitExecutors && isExecutionOp(head)) {
                buildStandaloneExec(ctx, head, args);
                return;
            }
            throw new PlurnkParseError(
                call.position.line,
                call.position.column,
                "parser",
                `Unknown tool \`${head}\`.`,
                "error",
                workingCall(tier, "plurnk", "read", '{ path: "file.txt" }'),
            );
        }
        if (chain.length === 2) {
            const [service = "", tool = ""] = chain;
            const lowerService = service.trim().toLowerCase();
            if (service === "plurnk" || (tier === "model" && lowerService === "plurnk")) {
                dispatchPlurnkTool(tool, args);
                return;
            }
            const knownRuntime = executorSpellings.get(lowerService);
            if (knownRuntime !== undefined && BUILTIN_STANDALONE_EXECUTORS.has(knownRuntime)) {
                if ((tool.includes("/") || isBareScriptFilename(knownRuntime, tool)) && isRecord(args[0]) && !Object.hasOwn(args[0], "script")) {
                    buildStandaloneExec(ctx, knownRuntime, [{ ...args[0], script: tool }, ...args.slice(1)]);
                    return;
                }
                buildStandaloneExec(ctx, knownRuntime, args);
                return;
            }
            if (tier === "model") {
                const exactExternal = (options.executors ?? []).find((exec) => {
                    const execLower = exec.toLowerCase();
                    return execLower === lowerService && execLower !== "plurnk" && !BUILTIN_STANDALONE_EXECUTORS.has(execLower);
                });
                const isExplicitExternal = exactExternal !== undefined;
                if (!isExplicitExternal) {
                    const coreOp = CORE_OP_MAP.get(lowerService);
                    const aliasEditTool = coreOp === undefined
                        && (MODEL_PLURNK_WRITE_TOOLS.has(lowerService) || MODEL_PLURNK_EDIT_TOOLS.has(lowerService))
                        ? lowerService
                        : undefined;
                    const serviceVerb = coreOp ?? aliasEditTool;
                    if (serviceVerb !== undefined) {
                        const trimmedTool = tool.trim();
                        const canFoldToolAsPath = (
                            coreOp === "read"
                            || coreOp === "find"
                            || coreOp === "edit"
                            || coreOp === "kill"
                            || aliasEditTool !== undefined
                        )
                            && trimmedTool.length > 0
                            && trimmedTool.toLowerCase() !== serviceVerb
                            && (trimmedTool.includes("/") || trimmedTool.includes("://") || trimmedTool.includes(".") || trimmedTool.includes("*"));
                        if (canFoldToolAsPath && args.length === 0) {
                            dispatchPlurnkTool(serviceVerb, [{ path: trimmedTool }]);
                            return;
                        }
                        if (
                            canFoldToolAsPath
                            && isRecord(args[0])
                            && args[0].path === undefined
                            && args[0].paths === undefined
                            && args[0].target === undefined
                            && args[0].targets === undefined
                            && args[0].uri === undefined
                            && args[0].file === undefined
                            && args[0].filePath === undefined
                            && args[0].file_path === undefined
                        ) {
                            dispatchPlurnkTool(serviceVerb, [{ ...args[0], path: trimmedTool }, ...args.slice(1)]);
                            return;
                        }
                        dispatchPlurnkTool(serviceVerb, args);
                        return;
                    }
                    if (lowerService === "notes") {
                        const lowerTool = tool.trim().toLowerCase();
                        const firstRec = isRecord(args[0]) ? args[0] : null;
                        const hasNotePayload = (typeof args[0] === "string" && args[0].trim().length > 0)
                            || (firstRec !== null && [
                                "text", "content", "body", "note", "message",
                                "title", "discovery", "discoveries", "fact", "facts",
                                "finding", "findings", "summary", "observation", "observations",
                            ].some((k) => typeof firstRec[k] === "string" && firstRec[k].trim().length > 0));
                        if (hasNotePayload && lowerTool !== "list" && lowerTool !== "ls" && lowerTool !== "find" && lowerTool !== "search" && lowerTool !== "read") {
                            dispatchPlurnkTool("note", args);
                            return;
                        }
                        const aside = ctx.resolveAside(firstRec);
                        const findArgs: Record<string, unknown> = { path: "log:///*/*/*/note" };
                        if (aside !== null) findArgs.aside = aside;
                        const needle = firstRec?.pattern ?? firstRec?.query ?? firstRec?.matcher;
                        if (typeof needle === "string" && needle.trim().length > 0) {
                            findArgs.pattern = needle;
                        }
                        buildReadOrFind(ctx, "find", [findArgs]);
                        return;
                    }
                    if (lowerService === "mcp") {
                        const trimmedTool = tool.trim();
                        const lowerTool = trimmedTool.toLowerCase();
                        if ((lowerTool === "call" || lowerTool === "invoke" || lowerTool === "run" || lowerTool === "mcp") && isRecord(args[0])) {
                            dispatchPlurnkTool("mcp", args);
                            return;
                        }
                        const mcpTriple = /^mcp__([A-Za-z0-9_-]+)__(.+)$/u.exec(trimmedTool);
                        if (mcpTriple !== null) {
                            dispatchCall({ chain: [mcpTriple[1], mcpTriple[2]], args, position: call.position });
                            return;
                        }
                        const dblSplit = /^([A-Za-z0-9_-]+)__(.+)$/u.exec(trimmedTool);
                        if (dblSplit !== null) {
                            dispatchCall({ chain: [dblSplit[1], dblSplit[2]], args, position: call.position });
                            return;
                        }
                        const dotSplit = /^([A-Za-z0-9_-]+)\.(.+)$/u.exec(trimmedTool);
                        if (dotSplit !== null) {
                            dispatchCall({ chain: [dotSplit[1], dotSplit[2]], args, position: call.position });
                            return;
                        }
                        if (lowerTool === "describe" || lowerTool === "help") {
                            const aside = ctx.resolveAside(isRecord(args[0]) ? args[0] : null);
                            buildReadOrFind(ctx, "read", [{ path: "mcp:///plurnk/mcp.json", ...(aside === null ? {} : { aside }) }]);
                            return;
                        }
                        if (lowerTool === "list" || lowerTool === "servers" || lowerTool === "status") {
                            dispatchPlurnkTool("mcp", args.length === 0 ? [{}] : args);
                            return;
                        }
                        if (lowerTool === "discover" || lowerTool === "add" || lowerTool === "enable" || lowerTool === "disable" || lowerTool === "remove") {
                            if (lowerTool === "discover" && typeof args[0] === "string") {
                                dispatchPlurnkTool("mcp", [{ discover: args[0] }]);
                                return;
                            }
                            const firstObj: Record<string, unknown> = isRecord(args[0]) ? { ...args[0] } : {};
                            if (lowerTool === "discover" && firstObj.discover === undefined) {
                                firstObj.discover = firstObj.query ?? true;
                                delete firstObj.query;
                            } else if (lowerTool === "remove" && firstObj.remove === undefined) {
                                firstObj.remove = true;
                            } else if (lowerTool === "enable" && firstObj.enabled === undefined) {
                                firstObj.enabled = true;
                            } else if (lowerTool === "disable" && firstObj.enabled === undefined) {
                                firstObj.enabled = false;
                            }
                            dispatchPlurnkTool("mcp", [firstObj, ...args.slice(1)]);
                            return;
                        }
                    }
                }
                const resolvedExternal = exactExternal
                    ?? (!executorSpellings.has(lowerService) ? resolveModelExternalExecutor(service, options.executors) : null);
                const lowerTool = tool.trim().toLowerCase();
                const registeredTargets = resolvedExternal !== null
                    ? lookupRegisteredTargets(options.executorTargets, resolvedExternal)
                    : undefined;
                const serverOwnsOrMayOwnTool = resolvedExternal !== null
                    && (registeredTargets === undefined || registeredTargets.some((t) => t.toLowerCase() === lowerTool));
                if (!serverOwnsOrMayOwnTool) {
                    const isSchemeDataVerb = lowerTool === "read"
                        || lowerTool === "find"
                        || lowerTool === "edit"
                        || lowerTool === "kill"
                        || MODEL_PLURNK_SEARCH_TOOLS.has(lowerTool)
                        || MODEL_PLURNK_WRITE_TOOLS.has(lowerTool)
                        || MODEL_PLURNK_EDIT_TOOLS.has(lowerTool);
                    if (isSchemeDataVerb) {
                        const schemes = new Set<string>([
                            lowerService,
                            ...(resolvedExternal !== null ? [resolvedExternal.toLowerCase()] : []),
                        ]);
                        const allowMcpDoc = lowerTool === "read"
                            || lowerTool === "find"
                            || MODEL_PLURNK_SEARCH_TOOLS.has(lowerTool);
                        const targets = extractCallTargetStrings(args);
                        if (targets.length > 0 && targets.every((t) => matchesServerUri(t, schemes, allowMcpDoc))) {
                            dispatchPlurnkTool(lowerTool, args);
                            return;
                        }
                    }
                    if (resolvedExternal !== null && registeredTargets !== undefined) {
                        if (
                            lowerTool === "mcp"
                            && (args.length === 0 || args[0] === undefined || args[0] === null || isRecord(args[0]))
                        ) {
                            const rawFirst = isRecord(args[0]) ? args[0] : null;
                            const aside = ctx.resolveAside(rawFirst);
                            const firstObj: Record<string, unknown> = rawFirst !== null ? { ...rawFirst } : {};
                            delete firstObj.aside;
                            for (const key of COMMENTARY_ASIDE_KEYS) delete firstObj[key];
                            const hasServerMutationKey = [
                                "type", "command", "url", "authorization",
                                "plurnkWorkspace", "plurnkSession", "enabled", "remove",
                                "name", "alias", "server", "id", "key",
                            ].some((k) => firstObj[k] !== undefined);
                            if (firstObj.discover === undefined) {
                                if (hasServerMutationKey) {
                                    if (["name", "alias", "server", "id", "key"].every((k) => firstObj[k] === undefined)) {
                                        firstObj.alias = resolvedExternal;
                                    }
                                } else if (firstObj.query === undefined) {
                                    firstObj.query = resolvedExternal;
                                }
                            }
                            const prevAside = activeDefaultAside;
                            if (prevAside === null && aside !== null) activeDefaultAside = aside;
                            try {
                                buildPlurnkTool(ctx, "mcp", [firstObj, ...args.slice(1)]);
                            } finally {
                                activeDefaultAside = prevAside;
                            }
                            return;
                        }
                        if (
                            MODEL_PLURNK_INTROSPECTION_TOOLS.has(lowerTool)
                            || (lowerTool === "list" && !hasNonEmptyListTarget(args))
                        ) {
                            const firstRec = isRecord(args[0]) ? args[0] : null;
                            const aside = ctx.resolveAside(firstRec);
                            const rawNamed = typeof args[0] === "string"
                                ? args[0].trim()
                                : firstRec !== null
                                    ? [firstRec.tool, firstRec.name, firstRec.verb, firstRec.topic, firstRec.target]
                                        .find((v): v is string => typeof v === "string" && v.trim().length > 0)
                                        ?.trim()
                                    : undefined;
                            const matchedRegTool = rawNamed !== undefined
                                ? registeredTargets.find((t) => t.toLowerCase() === rawNamed.toLowerCase())
                                : undefined;
                            if (matchedRegTool !== undefined) {
                                buildReadOrFind(ctx, "read", [{
                                    path: `mcp:///${resolvedExternal}/${matchedRegTool}.json`,
                                    ...(aside === null ? {} : { aside }),
                                }]);
                                return;
                            }
                            if (registeredTargets.length > 0) {
                                buildReadOrFind(ctx, "read", [{
                                    path: `mcp:///${resolvedExternal}.md`,
                                    ...(aside === null ? {} : { aside }),
                                }]);
                                return;
                            }
                            const prevAside = activeDefaultAside;
                            if (prevAside === null && aside !== null) activeDefaultAside = aside;
                            try {
                                buildPlurnkTool(ctx, "mcp", [{ query: resolvedExternal }]);
                            } finally {
                                activeDefaultAside = prevAside;
                            }
                            return;
                        }
                    }
                }
                if (resolvedExternal !== null) {
                    buildMcpCall(ctx, resolvedExternal, tool, args);
                    return;
                }
            }
            buildMcpCall(ctx, service, tool, args);
            return;
        }
        if (chain.length === 3 && chain[0]?.toLowerCase() === "plurnk") {
            const [, service = "", tool = ""] = chain;
            buildMcpCall(ctx, service, tool, args);
            return;
        }
        throw new PlurnkParseError(
            call.position.line,
            call.position.column,
            "parser",
            `Invalid call target \`${chain.join(".")}\`.`,
            "error",
            workingCall(tier, "plurnk", "read", '{ path: "file.txt" }'),
        );
    };

    const lowerCalls = (
        produceCalls: () => readonly ParsedCall[],
        chunkPosition: Position,
        defaultAside: string | null,
        attempt: ParseAttempt,
    ): ParseItem[] => {
        activePosition = chunkPosition;
        activeDefaultAside = defaultAside;
        activeChunkStatements = [];
        const items: ParseItem[] = [];
        try {
            const calls = produceCalls();
            for (const call of calls) {
                activeDefaultAside = call.aside ?? defaultAside;
                dispatchCall(call);
            }
            for (const stmt of activeChunkStatements) {
                items.push({ kind: "statement", statement: stmt });
            }
        } catch (err) {
            const fallbackRecovery = workingCall(tier, "plurnk", "read", '{ path: "file.txt" }');
            if (err instanceof PlurnkParseError) {
                const pos = err.line === 0 && err.column === 0 ? chunkPosition : { line: err.line, column: err.column };
                const normalized = new PlurnkParseError(
                    pos.line,
                    pos.column,
                    err.source,
                    err.message,
                    err.severity,
                    err.severity === "error" ? (err.recovery ?? fallbackRecovery) : err.recovery,
                    err.operationOmitted,
                );
                items.push({ kind: "error", error: normalized, attempt });
            } else {
                const msg = err instanceof Error ? err.message : String(err);
                items.push({
                    kind: "error",
                    error: new PlurnkParseError(
                        chunkPosition.line,
                        chunkPosition.column,
                        "parser",
                        `Tool call error: ${msg}`,
                        "error",
                        fallbackRecovery,
                    ),
                    attempt,
                });
            }
        }
        return items;
    };

    return {
        executorSpellings,
        lowerCalls,
    };
};
