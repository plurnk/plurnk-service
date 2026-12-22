import { errnoCode, isRecord } from "@plurnk/plurnk-contracts";
import { parseEnv } from "node:util";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import Meta, { type PackageCandidate } from "@plurnk/plurnk-meta";
import modulesManifest from "@plurnk/plurnk-modules/package.json" with { type: "json" };

type SemverTuple = readonly [number, number, number];

const parseSemverTuple = (raw: string): SemverTuple | null => {
    const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/u.exec(raw.trim());
    if (match === null) return null;
    const major = Number.parseInt(match[1] ?? "", 10);
    const minor = match[2] !== undefined ? Number.parseInt(match[2], 10) : 0;
    const patch = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;
    if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
    return [major, minor, patch];
};

const compareSemver = (left: SemverTuple, right: SemverTuple): number => {
    if (left[0] !== right[0]) return left[0] - right[0];
    if (left[1] !== right[1]) return left[1] - right[1];
    return left[2] - right[2];
};

const satisfiesComparator = (token: string, actual: SemverTuple): boolean => {
    if (token === "" || token === "*" || token === "x" || token === "X") return true;
    const wildcard = /^v?(\d+)(?:\.(\d+|x|X|\*))?(?:\.(x|X|\*))?$/u.exec(token);
    if (wildcard !== null) {
        const major = Number.parseInt(wildcard[1] ?? "", 10);
        if (actual[0] !== major) return false;
        const minorPart = wildcard[2];
        if (minorPart === undefined || minorPart === "x" || minorPart === "X" || minorPart === "*") return true;
        return actual[1] === Number.parseInt(minorPart, 10);
    }
    const opMatch = /^(\^|~|>=|<=|>|<|=)?v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/u.exec(token);
    if (opMatch === null) return false;
    const op = opMatch[1] ?? "=";
    const major = Number.parseInt(opMatch[2] ?? "", 10);
    const hasMinor = opMatch[3] !== undefined;
    const minor = hasMinor ? Number.parseInt(opMatch[3] ?? "", 10) : 0;
    const patch = opMatch[4] !== undefined ? Number.parseInt(opMatch[4] ?? "", 10) : 0;
    const target: SemverTuple = [major, minor, patch];
    if (op === "^") {
        if (compareSemver(actual, target) < 0) return false;
        if (major > 0) return actual[0] === major;
        if (hasMinor && minor > 0) return actual[0] === 0 && actual[1] === minor;
        return hasMinor ? compareSemver(actual, target) === 0 : actual[0] === 0;
    }
    if (op === "~") {
        if (compareSemver(actual, target) < 0) return false;
        return hasMinor ? actual[0] === major && actual[1] === minor : actual[0] === major;
    }
    if (op === ">=") return compareSemver(actual, target) >= 0;
    if (op === ">") return compareSemver(actual, target) > 0;
    if (op === "<=") return compareSemver(actual, target) <= 0;
    if (op === "<") return compareSemver(actual, target) < 0;
    return compareSemver(actual, target) === 0;
};

export const satisfiesSemverRange = (range: string, actualVersion: string): boolean => {
    const actual = parseSemverTuple(actualVersion);
    if (actual === null) return false;
    const trimmed = range.trim();
    if (trimmed.length === 0) return true;
    return trimmed.split("||").some((branch) => {
        const tokens = branch
            .trim()
            .replace(/([><=~^])\s+/gu, "$1")
            .split(/\s+/u)
            .filter((t) => t.length > 0);
        return tokens.length > 0 && tokens.every((tok) => satisfiesComparator(tok, actual));
    });
};

// {§module-lifecycle} Minimum compatible major version for optional first-party daemon modules.
const OPTIONAL_MODULE_MIN_MAJOR: Readonly<Record<string, number>> = Object.freeze({
    "@plurnk/plurnk-otel": 1,
    "@plurnk/plurnk-web": 4,
});

export const isCompatibleOptionalPackage = async (dir: string, packageName: string): Promise<boolean> => {
    const minMajor = OPTIONAL_MODULE_MIN_MAJOR[packageName];
    let raw: string;
    try {
        raw = await readFile(join(dir, "package.json"), "utf8");
    } catch (cause) {
        if (errnoCode(cause) === "ENOENT") return false;
        throw cause;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return minMajor === undefined;
    }
    if (!isRecord(parsed)) return minMajor === undefined;
    if (minMajor !== undefined) {
        if (typeof parsed.version !== "string") return false;
        const major = Number.parseInt(parsed.version.split(".")[0] ?? "", 10);
        if (!Number.isSafeInteger(major) || major < minMajor) return false;
    }
    if (isRecord(parsed.plurnk) && parsed.plurnk.kind === "module" && isRecord(parsed.peerDependencies)) {
        const peerModules = parsed.peerDependencies["@plurnk/plurnk-modules"];
        if (typeof peerModules === "string" && !satisfiesSemverRange(peerModules, modulesManifest.version)) {
            return false;
        }
    }
    return true;
};

// Each first-party `@plurnk/*` package owns its configuration keys and panel ({§operator-config-precedence}).
// The daemon assembles those files into the lowest-precedence floor and renders the same sources
// on demand through `config defaults`, never a second file. Duplicate ownership fails boot naming
// both packages.
export type EnvDefaultsFile = {
    owner: string;                    // package name (or "@plurnk/plurnk-service" for the host)
    text: string;                     // the raw file — comments included; the catalog preserves them
    parsed: Record<string, string>;
    reference?: string;               // declaration file label when distinct from ".env.defaults"
};

export default class EnvDefaults {

    static async #readDefaults(dir: string, owner: string): Promise<EnvDefaultsFile | null> {
        let text: string;
        try { text = await readFile(join(dir, ".env.defaults"), "utf8"); }
        catch (cause) {
            if (errnoCode(cause) === "ENOENT") return null;
            throw new Error(`${owner}: cannot read .env.defaults.`, { cause });
        }
        // parseEnv never throws — it silently mints junk keys from malformed lines. Malformed =
        // any parsed key that isn't a valid env name; crash naming the owner — a broken defaults
        // file is a broken package, never a silently-degraded floor.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- parseEnv's Dict typing admits undefined values its parser never yields
        const parsed = parseEnv(text) as Record<string, string>;
        const junk = Object.keys(parsed).filter((k) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
        if (junk.length > 0) throw new Error(`${owner}: malformed .env.defaults — invalid key(s): ${junk.map((k) => JSON.stringify(k)).join(", ")}`);
        return { owner, text, parsed };
    }

    // The installed ecosystem members, name-sorted: packages in the `@plurnk/*` scope plus
    // exact third-party extension packages authorized in `PLURNK_SERVICE_EXTENSIONS` ({§extension-discovery}).
    // The defaults floor and the plurnk skill's contracts index share this one membership
    // ({§tools-resource-materialization}).
    static members(
        dirs: readonly PackageCandidate[],
        env: Readonly<Record<string, string | undefined>> = process.env,
    ): PackageCandidate[] {
        let allowed: ReadonlySet<string>;
        try {
            allowed = Meta.allowedExtensions(env);
        } catch {
            allowed = new Set<string>();
        }
        return dirs
            .filter((candidate) => Meta.isAdmittedExtensionPackage(candidate.name, allowed))
            .toSorted((a, b) => a.name.localeCompare(b.name));
    }

    static async compatibleMembers(dirs: readonly PackageCandidate[]): Promise<PackageCandidate[]> {
        const sorted = EnvDefaults.members(dirs);
        const compatible = await Promise.all(sorted.map(({ dir, name }) => isCompatibleOptionalPackage(dir, name)));
        return sorted.filter((_, index) => compatible[index]);
    }

    static async #memberFiles(dirs: readonly PackageCandidate[]): Promise<EnvDefaultsFile[]> {
        const files: EnvDefaultsFile[] = [];
        for (const { dir, name } of await EnvDefaults.compatibleMembers(dirs)) {
            const file = await EnvDefaults.#readDefaults(dir, name);
            if (file !== null) files.push(file);
        }
        return files;
    }

    // The host's own file first, then every installed `@plurnk/*` member's, name-sorted (deterministic).
    // The host is excluded from the member scan — a workspace checkout symlinks the daemon
    // into node_modules as its own member, and self-vs-self is not a collision.
    static async collect(serviceRoot: string, nodeModules: string): Promise<EnvDefaultsFile[]> {
        const own = await EnvDefaults.#readDefaults(serviceRoot, "@plurnk/plurnk-service");
        if (own === null) throw new Error("@plurnk/plurnk-service: .env.defaults missing from the package root — the shipped floor is not optional");
        const members = await EnvDefaults.#memberFiles(await Meta.packageDirs(nodeModules));
        return [own, ...members.filter((m) => m.owner !== own.owner)];
    }

    // The ONE law: global key uniqueness. A collision names both claimants — it is also the
    // deliberate handoff signal when a sibling adopts a section the host carried for it.
    static merge(files: readonly EnvDefaultsFile[]): Map<string, { value: string; owner: string }> {
        const merged = new Map<string, { value: string; owner: string }>();
        for (const { owner, parsed } of files) {
            for (const [key, value] of Object.entries(parsed)) {
                const prior = merged.get(key);
                if (prior !== undefined) throw new Error(`env-defaults collision: ${key} is claimed by both ${prior.owner} and ${owner} — a knob has exactly one owner`);
                merged.set(key, { value, owner });
            }
        }
        return merged;
    }

    // The floor: set-if-unset, under everything the operator already set.
    static apply(merged: ReadonlyMap<string, { value: string; owner: string }>): void {
        for (const [key, { value }] of merged) process.env[key] ??= value;
    }

    // The operator's on-demand catalog: every member's raw file (comments are
    // the docs), owner-labelled, with no effective values or persisted copy.
    static renderCatalog(files: readonly EnvDefaultsFile[]): string {
        const head = [
            "# Plurnk installed configuration defaults",
            "# Generated on demand from each installed package's .env.defaults.",
            "# This output is documentation, not an input file. Put user overrides in",
            "# $XDG_CONFIG_HOME/plurnk/.env, a file selected with --config or --env-file,",
            "# or the shell environment. A working directory's .env is not read.",
            "# Effective secret values are never projected here.",
            "",
        ].join("\n");
        return head + files.map(({ owner, text }) => `# ═══ ${owner} ═══\n${text.trimEnd()}\n`).join("\n");
    }
}
