// Auto-derives admin-CLI flags from the service's .env.defaults. Per the "speak in DSL,
// not plumbing" / single-source-of-truth ethos: .env.defaults is the
// canonical config doc ({§operator-config-precedence}); the CLI's --flag surface mirrors it.
//
// Rules ({§operator-config-precedence}):
//   - Each PLURNK_* env var becomes a --kebab-cased flag (prefix stripped).
//   - Comment line(s) immediately above (no blank line between) become the
//     -h description. Section headers (# --- xxx ---) are delimiters,
//     not descriptions.
//   - Multi-line descriptions are joined with spaces.
//   - Vars without a comment show their environment name and default in -h.

import { readFile } from "node:fs/promises";
import EnvCatalog from "./env-catalog.ts";

export interface FlagDescriptor {
    flagName: string;
    envName: string;
    defaultValue: string;
    description: string | null;
}

export default class EnvFlags {
    static #isSectionDelimiter(line: string): boolean { return /^#\s*---/.test(line); }
    static #isCommentLine(line: string): boolean { return /^\s*#/.test(line); }
    static #isBlank(line: string): boolean { return line.trim().length === 0; }

    static #extractCommentText(line: string): string { return line.replace(/^\s*#\s?/, "").trim(); }

    static #envNameToFlag(envName: string): string {
        return "--" + envName.replace(/^PLURNK_/, "").toLowerCase().replace(/_/g, "-");
    }

    static #stripQuotes(s: string): string {
        if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
            return s.slice(1, -1);
        }
        return s;
    }

    static parseEnvDefaultsContent(content: string): FlagDescriptor[] {
        const lines = content.split("\n");
        const flags: FlagDescriptor[] = [];
        let buffer: string[] = [];

        for (const line of lines) {
            if (EnvFlags.#isBlank(line)) { buffer = []; continue; }
            if (EnvFlags.#isSectionDelimiter(line)) { buffer = []; continue; }
            if (EnvFlags.#isCommentLine(line)) {
                const text = EnvFlags.#extractCommentText(line);
                // An optional knob's or a family's commented declaration ends its own description;
                // what follows describes the next key.
                if (text.length === 0 || EnvCatalog.declaredName(text) !== null) { buffer = []; continue; }
                buffer.push(text);
                continue;
            }
            // Variable assignment line
            const match = line.match(/^(PLURNK_[A-Z_]+)=(.*)$/);
            if (match === null) {
                buffer = [];
                continue;
            }
            const envName = match[1];
            const defaultValue = EnvFlags.#stripQuotes(match[2].trim());
            const cleaned = buffer.length > 0 ? EnvCatalog.stripCitations(buffer.join(" ")) : "";
            const description = cleaned.length > 0 ? cleaned : null;
            flags.push({ flagName: EnvFlags.#envNameToFlag(envName), envName, defaultValue, description });
            buffer = [];
        }

        return flags;
    }

    static async parseEnvDefaults(path: string): Promise<FlagDescriptor[]> {
        const content = await readFile(path, "utf8");
        return EnvFlags.parseEnvDefaultsContent(content);
    }

    // One-line-per-flag terse format. Descriptions, when present, share the
    // flag's line; otherwise the env name and default carry the meaning.
    static formatFlagsHelp(flags: FlagDescriptor[]): string {
        if (flags.length === 0) return "";
        const compactPreview = (value: string): string => value.length > 64 ? `${value.slice(0, 60)}…` : value;
        const lines: string[] = [];
        const flagWidth = Math.max(...flags.map((f) => f.flagName.length));
        for (const f of flags) {
            const pad = " ".repeat(Math.max(0, flagWidth - f.flagName.length) + 2);
            const shownDefault = compactPreview(f.defaultValue);
            const trailer = f.description !== null
                ? `${f.description}  (${f.envName}=${shownDefault})`
                : `${f.envName}=${shownDefault}`;
            lines.push(`  ${f.flagName}${pad}${trailer}`);
        }
        return lines.join("\n");
    }
}
