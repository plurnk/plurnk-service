import { isAbsolute, posix, resolve } from "node:path";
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

export default class PathGlob {
    static matches(pathname: string, pattern: string): boolean {
        return minimatch(pathname, pattern, options);
    }

    // {§find} {§membership-auto-add} (#1717): when a relative pattern crosses filesystem root `/`,
    // `glob` emits an absolute pathname. Convert it back to its canonical `cwd`-relative POSIX key
    // so traversal and matching always agree on the same key spelling.
    static async *iterate(pattern: string, cwd: string, staticDir?: string): AsyncIterableIterator<string> {
        const base = resolve(cwd).replaceAll("\\", "/");
        const patternIsAbsolute = isAbsolute(pattern);
        for await (const entry of globIterate(pattern, {
            ...options,
            cwd,
            ...(staticDir === undefined ? {} : {
                ignore: {
                    ignored: () => false,
                    childrenIgnored: (node) => {
                        if (node.name !== ".git" && node.name !== "node_modules") return false;
                        const full = node.fullpath();
                        return staticDir !== full && !staticDir.startsWith(`${full}/`);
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
