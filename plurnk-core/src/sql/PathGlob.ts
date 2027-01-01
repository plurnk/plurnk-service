import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { errnoCode } from "@plurnk/plurnk-contracts";
import { globIterate } from "glob";
import { escape, minimatch } from "minimatch";

// {§find} Node's fixed windowsPathsNoEscape setting cannot express
// POSIX filename escapes. Matching and disk traversal use the same public engine.
const options = {
    windowsPathsNoEscape: false,
    nonegate: true,
    nocomment: true,
    nocase: process.platform === "win32" || process.platform === "darwin",
    nocaseMagicOnly: true,
    optimizationLevel: 2,
};

// {§membership} `.ignore` / `.gitignore` rules match leading-dot segments with `*` / `**`.
const ignoreMatchOptions = {
    ...options,
    dot: true,
};

export interface IgnoreSource {
    readonly file: string;
    readonly line: number;
}

export interface IgnoreDecision {
    readonly ignored: boolean;
    readonly source: IgnoreSource;
}

interface ParsedIgnoreRule {
    readonly glob: string;
    readonly negated: boolean;
    readonly directoryOnly: boolean;
    readonly line: number;
}

export interface ParsedIgnoreFile {
    readonly dir: string;
    readonly file: string;
    readonly rules: readonly ParsedIgnoreRule[];
    readonly hasNegation: boolean;
}

interface IgnoreDiscovery {
    readonly files: ReadonlyMap<string, ParsedIgnoreFile>;
    readonly reachableDirs: ReadonlySet<string>;
    readonly unignoredDirs: ReadonlySet<string>;
    readonly hasNegation: boolean;
}

const strictAncestorDirsOf = (relPath: string): string[] => {
    const dirs = [""];
    let idx = relPath.indexOf("/");
    while (idx !== -1) {
        dirs.push(relPath.slice(0, idx));
        idx = relPath.indexOf("/", idx + 1);
    }
    return dirs;
};

const readIgnoreFileAt = async (
    absPath: string,
    dir: string,
    displayFile: string,
): Promise<ParsedIgnoreFile | null> => {
    try {
        const content = await readFile(absPath, "utf8");
        return PathGlob.parseIgnore(content, dir, displayFile);
    } catch (cause) {
        if (errnoCode(cause) === "ENOENT" || errnoCode(cause) === "ENOTDIR") return null;
        throw cause;
    }
};

export default class PathGlob {
    static matches(pathname: string, pattern: string, opts?: { readonly dot?: boolean }): boolean {
        return minimatch(pathname, pattern, opts?.dot === true ? ignoreMatchOptions : options);
    }

    // {§membership} Parse one `.ignore` / `.gitignore` file under gitignore(5) / ripgrep syntax.
    static parseIgnore(content: string, dir: string, file: string): ParsedIgnoreFile {
        const rules: ParsedIgnoreRule[] = [];
        let hasNegation = false;
        const lines = content.split(/\r?\n/u);
        for (let index = 0; index < lines.length; index++) {
            const rawLine = lines[index] ?? "";
            let end = rawLine.length;
            while (end > 0 && rawLine[end - 1] === " ") {
                let backslashes = 0;
                for (let i = end - 2; i >= 0 && rawLine[i] === "\\"; i--) {
                    backslashes++;
                }
                if (backslashes % 2 === 1) break;
                end--;
            }
            let line = rawLine.slice(0, end);
            if (line.length === 0 || line.startsWith("#")) continue;
            let negated = false;
            if (line.startsWith("!")) {
                negated = true;
                line = line.slice(1);
                if (line.length === 0) continue;
            } else if (line.startsWith("\\#") || line.startsWith("\\!")) {
                line = line.slice(1);
            }
            let directoryOnly = false;
            if (line.endsWith("/")) {
                directoryOnly = true;
                while (line.endsWith("/")) {
                    line = line.slice(0, -1);
                }
                if (line.length === 0) continue;
            }
            const hasSlash = line.includes("/");
            const clean = line.startsWith("/") ? line.slice(1) : line;
            if (clean.length === 0) continue;
            const glob = hasSlash ? clean : `**/${clean}`;
            if (negated) hasNegation = true;
            rules.push({
                glob,
                negated,
                directoryOnly,
                line: index + 1,
            });
        }
        return { dir, file, rules, hasNegation };
    }

    // {§membership} Match rules from strict ancestors (`""` .. `dirname(relPath)`) against `relPath` itself.
    static matchTargetIgnore(
        relPath: string,
        isDir: boolean,
        ignoreFiles: ReadonlyMap<string, ParsedIgnoreFile>,
    ): IgnoreDecision | null {
        if (relPath === "" || ignoreFiles.size === 0) return null;
        let last: IgnoreDecision | null = null;
        for (const dir of strictAncestorDirsOf(relPath)) {
            const parsed = ignoreFiles.get(dir);
            if (parsed === undefined) continue;
            const relToDir = dir === "" ? relPath : relPath.slice(dir.length + 1);
            for (const rule of parsed.rules) {
                if (rule.directoryOnly && !isDir) continue;
                if (minimatch(relToDir, rule.glob, ignoreMatchOptions)) {
                    last = {
                        ignored: !rule.negated,
                        source: { file: parsed.file, line: rule.line },
                    };
                }
            }
        }
        return last;
    }

    // {§membership} Evaluate hierarchical `.ignore` rules top-down with ancestor directory pruning.
    static evaluateIgnoreSync(
        relPath: string,
        isDir: boolean,
        ignoreFiles: ReadonlyMap<string, ParsedIgnoreFile>,
        unprunedPrefix = "",
        skippedDirs?: ReadonlySet<string>,
    ): IgnoreDecision | null {
        if (relPath === "" || ignoreFiles.size === 0) return null;
        const ancestors = strictAncestorDirsOf(relPath);
        for (let i = 1; i < ancestors.length; i++) {
            const ancDir = ancestors[i];
            if (ancDir === undefined || skippedDirs?.has(ancDir) === true) continue;
            if (
                unprunedPrefix !== "" &&
                (ancDir === unprunedPrefix || unprunedPrefix.startsWith(`${ancDir}/`))
            ) {
                continue;
            }
            const ancDecision = PathGlob.matchTargetIgnore(ancDir, true, ignoreFiles);
            if (ancDecision?.ignored === true) return ancDecision;
        }
        return PathGlob.matchTargetIgnore(relPath, isDir, ignoreFiles);
    }

    // {§membership} Load `<baseDir>/<anc>/.ignore` along the ancestor directories of `relPaths` only.
    static async loadIgnoreAncestors(
        baseDir: string,
        relPaths: readonly string[],
        cache = new Map<string, Promise<ParsedIgnoreFile | null>>(),
        filename: ".ignore" | ".gitignore" = ".ignore",
    ): Promise<Map<string, ParsedIgnoreFile>> {
        const neededDirs = new Set<string>();
        for (const relPath of relPaths) {
            if (relPath === "" || relPath.startsWith("..") || isAbsolute(relPath)) continue;
            for (const dir of strictAncestorDirsOf(relPath)) {
                neededDirs.add(dir);
            }
        }
        const loaded = new Map<string, ParsedIgnoreFile>();
        await Promise.all(
            [...neededDirs].map(async (dir) => {
                const key = `${filename}\0${dir}`;
                let pending = cache.get(key);
                if (pending === undefined) {
                    const displayFile = dir === "" ? filename : `${dir}/${filename}`;
                    const absFile = dir === "" ? join(baseDir, filename) : join(baseDir, dir, filename);
                    pending = readIgnoreFileAt(absFile, dir, displayFile);
                    cache.set(key, pending);
                }
                const parsed = await pending;
                if (parsed !== null) loaded.set(dir, parsed);
            }),
        );
        return loaded;
    }

    // {§membership} Load `.git/info/exclude` + ancestor `.gitignore` files when `!dir/` un-ignores a directory.
    static async loadGitIgnoreFallback(
        repository: string,
        relPaths: readonly string[],
        cache = new Map<string, Promise<ParsedIgnoreFile | null>>(),
    ): Promise<Map<string, ParsedIgnoreFile>> {
        const gitFiles = await PathGlob.loadIgnoreAncestors(repository, relPaths, cache, ".gitignore");
        let excludePending = cache.get("info/exclude\0");
        if (excludePending === undefined) {
            excludePending = readIgnoreFileAt(
                join(repository, ".git", "info", "exclude"),
                "",
                ".git/info/exclude",
            );
            cache.set("info/exclude\0", excludePending);
        }
        const excludeFile = await excludePending;
        if (excludeFile !== null) {
            const rootGit = gitFiles.get("");
            if (rootGit === undefined) {
                gitFiles.set("", excludeFile);
            } else {
                gitFiles.set("", {
                    dir: "",
                    file: rootGit.file,
                    hasNegation: excludeFile.hasNegation || rootGit.hasNegation,
                    rules: [...excludeFile.rules, ...rootGit.rules],
                });
            }
        }
        return gitFiles;
    }

    // {§membership} Top-down BFS discovery of reachable `.ignore` files under `baseDir` (bounded by `scanDir`),
    // never following symlinks, `.git`, `node_modules`, or pruned directories.
    static async discoverIgnoreTree(
        baseDir: string,
        optionsArg: {
            readonly scanDir?: string;
            readonly signal?: AbortSignal;
            readonly stopAtNestedGit?: boolean;
            readonly isExternalDirPruned?: (relDirs: readonly string[]) => Promise<ReadonlySet<string>>;
        } = {},
    ): Promise<IgnoreDiscovery> {
        const resolvedBase = resolve(baseDir);
        const resolvedScan = resolve(optionsArg.scanDir ?? baseDir);
        const relScanRaw = relative(resolvedBase, resolvedScan).replaceAll("\\", "/");
        const relScan = relScanRaw === "" || relScanRaw.startsWith("..") || isAbsolute(relScanRaw)
            ? ""
            : relScanRaw;
        const stopAtNestedGit = optionsArg.stopAtNestedGit ?? true;
        const files = new Map<string, ParsedIgnoreFile>();
        const reachableDirs = new Set<string>([""]);
        const unignoredDirs = new Set<string>();
        let hasNegation = false;

        const loadAtDir = async (relDir: string): Promise<void> => {
            const displayFile = relDir === "" ? ".ignore" : `${relDir}/.ignore`;
            const absFile = relDir === "" ? join(resolvedBase, ".ignore") : join(resolvedBase, relDir, ".ignore");
            const parsed = await readIgnoreFileAt(absFile, relDir, displayFile);
            if (parsed !== null) {
                files.set(relDir, parsed);
                if (parsed.hasNegation) hasNegation = true;
            }
        };

        // Preload ancestor `.ignore` files from `baseDir` down to `relScan`.
        const scanAncestors = relScan === "" ? [""] : [...strictAncestorDirsOf(relScan), relScan];
        for (const anc of scanAncestors) {
            if (optionsArg.signal?.aborted) break;
            reachableDirs.add(anc);
            await loadAtDir(anc);
        }

        let frontier: string[] = [relScan];
        while (frontier.length > 0 && !optionsArg.signal?.aborted) {
            const undecidedNext: string[] = [];
            const definitelyNext: string[] = [];
            for (const relDir of frontier) {
                if (optionsArg.signal?.aborted) break;
                const absDir = relDir === "" ? resolvedBase : join(resolvedBase, relDir);
                const entries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
                if (stopAtNestedGit && relDir !== "" && entries.some((entry) => entry.name === ".git")) {
                    continue;
                }
                for (const entry of entries) {
                    if (!entry.isDirectory()) continue; // Dirent.isDirectory() is false on symlinks (no loop risk)
                    if (entry.name === ".git" || entry.name === "node_modules") continue;
                    const childRel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
                    const decision = PathGlob.evaluateIgnoreSync(childRel, true, files, relScan);
                    if (decision !== null) {
                        if (!decision.ignored) {
                            unignoredDirs.add(childRel);
                            definitelyNext.push(childRel);
                        }
                    } else {
                        undecidedNext.push(childRel);
                    }
                }
            }
            const externallyPruned =
                undecidedNext.length > 0 && optionsArg.isExternalDirPruned !== undefined
                    ? await optionsArg.isExternalDirPruned(undecidedNext)
                    : new Set<string>();
            const nextFrontier = [
                ...definitelyNext,
                ...undecidedNext.filter((dir) => !externallyPruned.has(dir)),
            ];
            await Promise.all(
                nextFrontier.map(async (dir) => {
                    reachableDirs.add(dir);
                    await loadAtDir(dir);
                }),
            );
            frontier = nextFrontier;
        }

        return { files, reachableDirs, unignoredDirs, hasNegation };
    }

    // {§find} {§membership} {§membership-auto-add} (#1717, #1866): when a relative pattern crosses filesystem root `/`,
    // `glob` emits an absolute pathname. Convert it back to its canonical `cwd`-relative POSIX key
    // so traversal and matching always agree on the same key spelling. When `respectIgnore` is true,
    // honor hierarchical `.ignore` exclusions and `!` re-inclusions while allowing explicit `staticDir` targets.
    static async *iterate(
        pattern: string,
        cwd: string,
        staticDir?: string,
        iterateOptions?: { readonly respectIgnore?: boolean },
    ): AsyncIterableIterator<string> {
        const resolvedCwd = resolve(cwd);
        const base = resolvedCwd.replaceAll("\\", "/");
        const patternIsAbsolute = isAbsolute(pattern);
        const respectIgnore = iterateOptions?.respectIgnore === true;
        const discovery = respectIgnore
            ? await PathGlob.discoverIgnoreTree(resolvedCwd, {
                  ...(staticDir === undefined ? {} : { scanDir: staticDir }),
              })
            : null;
        const ignoreFiles = discovery?.files;
        const hasIgnoreRules = ignoreFiles !== undefined && ignoreFiles.size > 0;
        const relStaticRaw = staticDir === undefined
            ? ""
            : relative(resolvedCwd, resolve(staticDir)).replaceAll("\\", "/");
        const relStatic = relStaticRaw === "" || relStaticRaw.startsWith("..") || isAbsolute(relStaticRaw)
            ? ""
            : relStaticRaw;

        const useCustomIgnore = staticDir !== undefined || hasIgnoreRules;
        for await (const entry of globIterate(pattern, {
            ...options,
            cwd,
            ...(!useCustomIgnore ? {} : {
                ignore: {
                    ignored: (node) => {
                        const full = node.fullpath();
                        if (hasIgnoreRules && (node.name === ".git" || node.name === "node_modules")) {
                            if (staticDir === undefined) return true;
                            return staticDir !== full && !staticDir.startsWith(`${full}/`);
                        }
                        if (!hasIgnoreRules) return false;
                        const relNode = posix.relative(base, full.replaceAll("\\", "/"));
                        if (relNode === "" || relNode.startsWith("..") || isAbsolute(relNode)) return false;
                        const isDir = node.isDirectory();
                        if (isDir && relStatic !== "" && (relStatic === relNode || relStatic.startsWith(`${relNode}/`))) {
                            return false;
                        }
                        return PathGlob.evaluateIgnoreSync(relNode, isDir, ignoreFiles, relStatic)?.ignored === true;
                    },
                    childrenIgnored: (node) => {
                        const full = node.fullpath();
                        if (node.name === ".git" || node.name === "node_modules") {
                            if (staticDir === undefined) return hasIgnoreRules;
                            return staticDir !== full && !staticDir.startsWith(`${full}/`);
                        }
                        if (!hasIgnoreRules) return false;
                        const relNode = posix.relative(base, full.replaceAll("\\", "/"));
                        if (relNode === "" || relNode.startsWith("..") || isAbsolute(relNode)) return false;
                        if (relStatic !== "" && (relStatic === relNode || relStatic.startsWith(`${relNode}/`))) {
                            return false;
                        }
                        return PathGlob.evaluateIgnoreSync(relNode, true, ignoreFiles, relStatic)?.ignored === true;
                    },
                },
            }),
        })) {
            yield !patternIsAbsolute && isAbsolute(entry)
                ? posix.relative(base, entry.replaceAll("\\", "/"))
                : entry;
        }
    }

    static escape(literal: string): string {
        return escape(literal, { magicalBraces: true });
    }
}
