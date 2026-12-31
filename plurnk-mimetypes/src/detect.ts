import { basename } from "node:path";
import type { DetectInput, Registry } from "./types.ts";

const WELL_KNOWN_JSONC_PATH = /(?:^|[\\/])\.(?:vscode|devcontainer|zed)[\\/][^\\/]+\.json$/iu;
const WELL_KNOWN_JSONC_LEAF = /^(?:tsconfig|jsconfig)\..+\.json$/iu;

function isWellKnownJsoncPath(filePath: string, leaf: string): boolean {
    return WELL_KNOWN_JSONC_LEAF.test(leaf) || WELL_KNOWN_JSONC_PATH.test(filePath);
}

// Resolve a mimetype string from a path, explicit extension, or caller hint.
//
//   1. hint     — caller asserts a mimetype directly
//   2. filename — path's basename matches a registered special filename
//                 (Dockerfile, Makefile, tsconfig.json, etc.)
//   3. extension — explicit `ext` arg, or dotted suffixes of basename(path)
//                  longest-first (including leading-dot dotfiles and well-known
//                  JSONC configuration paths when `.jsonc` is registered)
//
// Returns the matched mimetype or null when no rule fires.
export function detect(input: DetectInput, registry: Registry): string | null {
    if (input.hint !== undefined && input.hint !== "") {
        return input.hint;
    }

    if (input.path !== undefined && input.path !== "") {
        const name = basename(input.path);
        const match = registry.byFilename.get(name);
        if (match !== undefined) return match;
    }

    if (input.ext !== undefined && input.ext !== "") {
        const match = registry.byExtension.get(normalizeExt(input.ext));
        if (match !== undefined) return match;
    } else if (input.path !== undefined && input.path !== "") {
        const leaf = basename(input.path);
        const firstDot = leaf.startsWith(".") ? 0 : leaf.indexOf(".", 1);
        for (let dot = firstDot; dot >= 0; dot = leaf.indexOf(".", dot + 1)) {
            const ext = leaf.slice(dot).toLowerCase();
            if (ext === ".json" && isWellKnownJsoncPath(input.path, leaf)) {
                const jsonc = registry.byExtension.get(".jsonc");
                if (jsonc !== undefined) return jsonc;
            }
            const match = registry.byExtension.get(ext);
            if (match !== undefined) return match;
        }
    }

    return null;
}

// Build an empty registry. Useful for tests and as a starting point before
// discover() populates real entries.
export function emptyRegistry(): Registry {
    return {
        byExtension: new Map<string, string>(),
        byFilename: new Map<string, string>(),
    };
}

function normalizeExt(ext: string): string {
    const lower = ext.toLowerCase();
    return lower.startsWith(".") ? lower : `.${lower}`;
}
