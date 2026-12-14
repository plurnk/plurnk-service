import { basename } from "node:path";
import type { DetectInput, Registry } from "./types.ts";

// Resolve a mimetype string from a path, explicit extension, or caller hint.
//
//   1. hint     — caller asserts a mimetype directly
//   2. filename — path's basename matches a registered special filename
//                 (Dockerfile, Makefile, etc.)
//   3. extension — explicit `ext` arg, or extname() of `path`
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
        for (let dot = leaf.indexOf(".", 1); dot > 0; dot = leaf.indexOf(".", dot + 1)) {
            const match = registry.byExtension.get(leaf.slice(dot).toLowerCase());
            if (match !== undefined) return match;
        }
    }

    // Dotfile fallback. A file whose whole basename is a leading-dot name
    // (`.env`, `.bashrc`, `.editorconfig`) has no extname() to match, and
    // discover() files `.`-prefixed declarations under byExtension — so match
    // the full basename there. Runs after extname so `foo.env` still resolves
    // by its `.env` extension first.
    if (input.path !== undefined && input.path !== "") {
        const name = basename(input.path).toLowerCase();
        if (name.startsWith(".")) {
            const match = registry.byExtension.get(name);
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
