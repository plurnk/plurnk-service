// The metaproject layer's membership slice — the mechanics every discovery
// surface shares ({§extension-discovery} / {§operator-config-precedence}):
//   - declaresKind:      the ONE package → kind representation.
//   - readManifest:      the ONE extension declaration read: a kind's manifest from
//                        package.json#plurnk for `@plurnk/*` or operator-admitted
//                        `PLURNK_SERVICE_EXTENSIONS` packages, or null for anything else.
//                        Field validation past the kind claim is the caller's.
//   - Knob:              the ONE environment reader: the panel's value by name, or a
//                        crash by name ({§env-knob}).
//   - ErrorDetail:       the ONE diagnostic-preview bound, per package knob
//                        ({§env-knob}).
//   - normalizeAttribution:
//                        one package declaration → one validated tag list.
//   - packageDirs:       scope-agnostic, symlink-aware enumeration of the Node
//                        resolution chain. Nearest package wins when npm splits
//                        a deployment across nested node_modules directories.
//                        Returns candidates; ORDERING AND FILTERING ARE THE
//                        CALLER'S POLICY.
//   - nearestNodeModules: deployment-root resolution — walk up to the nearest
//                        node_modules holding the ecosystem (witness: @plurnk).
//                        Registry installs hit the install root; workspace
//                        checkouts escape node_modules via symlink realpaths and
//                        land on the monorepo root's. Null when nothing is found;
//                        the fallback is the caller's policy.

import { createDecipheriv } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
    FunctionalityIdentity,
    FunctionalityOutcome,
    FunctionalityPreparation,
    FunctionalityPreparedDefinition,
    ProjectRootConfinement,
} from "@plurnk/plurnk-contracts";
import ConfigurationError from "./ConfigurationError.ts";

const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

export { default as Knob } from "./Knob.ts";
export { ConfigurationError };
export { default as ResourceEnvironment, type FunctionalityPosture } from "./ResourceEnvironment.ts";
export { default as ErrorDetail } from "./ErrorDetail.ts";

export const collectConfigurationFailures = (
    checks: ReadonlyArray<() => unknown>,
): Array<{ readonly key: string; readonly message: string }> => {
    const contained: Array<{ readonly key: string; readonly message: string }> = [];
    for (const check of checks) {
        try {
            check();
        } catch (cause) {
            if (!(cause instanceof ConfigurationError)) throw cause;
            contained.push({ key: cause.key, message: cause.message });
        }
    }
    return contained;
};

export const collectSettledRejections = (results: readonly PromiseSettledResult<unknown>[]): unknown[] =>
    results
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .flatMap((result) => result.reason instanceof AggregateError
            ? [...result.reason.errors]
            : [result.reason]);

export const settleAllOrAggregate = async (
    tasks: Iterable<Promise<unknown>>,
    message: string,
): Promise<void> => {
    const errors = collectSettledRejections(await Promise.allSettled(tasks));
    if (errors.length > 0) throw new AggregateError(errors, message);
};

export const openAes256GcmJson = (
    raw: Buffer,
    options: {
        readonly magic: Buffer;
        readonly key: Buffer;
        readonly aad: Buffer;
        readonly ivLength?: number;
        readonly tagLength?: number;
        readonly label?: string;
    },
): unknown => {
    const ivLength = options.ivLength ?? 12;
    const tagLength = options.tagLength ?? 16;
    const label = options.label ?? "AES-256-GCM envelope";
    if (raw.length <= options.magic.length + ivLength + tagLength) {
        throw new Error(`corrupt ${label}`);
    }
    if (!raw.subarray(0, options.magic.length).equals(options.magic)) {
        throw new Error(`invalid ${label} magic`);
    }
    const ivOffset = options.magic.length;
    const tagOffset = ivOffset + ivLength;
    const cipherOffset = tagOffset + tagLength;
    const decipher = createDecipheriv("aes-256-gcm", options.key, raw.subarray(ivOffset, tagOffset));
    decipher.setAAD(options.aad);
    decipher.setAuthTag(raw.subarray(tagOffset, cipherOffset));
    const plaintext = Buffer.concat([decipher.update(raw.subarray(cipherOffset)), decipher.final()]).toString("utf8");
    return JSON.parse(plaintext);
};

export interface FunctionalityWorkspacePaths {
    readonly home: string;
    readonly projectRoot: string | null;
    readonly projectRootConfinement?: ProjectRootConfinement;
    readonly workspaceName?: string;
    readonly configurationRoots: readonly {
        readonly scope: string;
        readonly directory: string;
    }[];
}

export const resolveFunctionalityPaths = async <Paths extends FunctionalityWorkspacePaths = FunctionalityWorkspacePaths>(
    seam: {
        workspacePaths(workspaceId: number): Promise<Paths>;
        servicePaths?(): Paths;
    },
    identity: FunctionalityIdentity,
    home: string,
): Promise<FunctionalityWorkspacePaths> => {
    if (identity.scope === "service") {
        if (seam.servicePaths !== undefined) return seam.servicePaths();
        return { home, projectRoot: null, configurationRoots: [], projectRootConfinement: "unrestricted" };
    }
    return await seam.workspacePaths(identity.workspaceId);
};

export const prepareFunctionalityDefinitions = <Definition extends object, Snapshot extends { readonly unavailable?: readonly string[] }>(
    preparation: FunctionalityPreparation<Definition, Snapshot>,
    isExempt: (workspaceId: number, alias: string, entry: FunctionalityPreparedDefinition<Definition>) => boolean,
): {
    readonly definitions: Map<string, Definition>;
    readonly exemptAliases: Set<string>;
    readonly carried: Set<string>;
    readonly outcomes: Map<string, FunctionalityOutcome>;
} => {
    preparation.signal.throwIfAborted();
    return {
        definitions: new Map([...preparation.enabled].map(([alias, { definition }]) => [alias, definition])),
        exemptAliases: new Set(
            [...preparation.enabled]
                .filter(([alias, entry]) => isExempt(preparation.workspaceId, alias, entry))
                .map(([alias]) => alias),
        ),
        carried: new Set(preparation.previous?.unavailable ?? []),
        outcomes: new Map<string, FunctionalityOutcome>(),
    };
};

export const unavailableFunctionalityAliases = (outcomes: ReadonlyMap<string, FunctionalityOutcome>): string[] =>
    [...outcomes].filter(([, outcome]) => outcome.state === "unavailable").map(([alias]) => alias);

export interface PackageCandidate {
    dir: string;
    name: string;
}

const EXTENSION_KINDS = ["exec", "mimetype", "module", "provider", "scheme"] as const;
export type ExtensionKind = typeof EXTENSION_KINDS[number];

// {§extension-discovery} — one admitted extension declaration, projected to its owning kind.
export interface ExtensionManifest {
    readonly manifestPath: string;
    readonly packageName: string;
    readonly plurnk: Record<string, unknown>;
}

export type ConfiguredExtensionInspection =
    | { readonly packageName: string; readonly status: "admitted"; readonly kind: ExtensionKind; readonly dir: string }
    | { readonly packageName: string; readonly status: "missing"; readonly detail: string }
    | { readonly packageName: string; readonly status: "invalid"; readonly dir: string; readonly detail: string };

export interface ScannedExtensionPackage {
    readonly dir: string;
    readonly manifestPath: string;
    readonly packageName: string;
    readonly plurnk: Record<string, unknown>;
    readonly attribution: ExtensionAttribution;
}

export interface ExtensionKindScan {
    readonly admitted: ScannedExtensionPackage[];
}

// Authored package.json shape retained only where a published kind descriptor
// requires that projection. Discovery and consumers exchange ExtensionAttribution.
export type ExtensionAttributionDeclaration = string | string[];
export type ExtensionAttribution = readonly string[];
export type PackageAttributions = ReadonlyMap<string, ExtensionAttribution>;

export interface ExtensionAttributionContext {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly loop: number;
    readonly turn: number;
    readonly attempt: number;
}

export interface ExtensionAttributionSource {
    attributions?(context: ExtensionAttributionContext): ExtensionAttributionDeclaration | null | undefined;
}

const REFERENCE_TEACHING = Object.freeze({
    session: Object.freeze({ source: "docs/session.md", scheme: "session" }),
    pattern: Object.freeze({ source: "docs/pattern.md", scheme: null }),
} as const);

// {§teaching-corpus} — the authored package membership is one exported fact;
// consumers decide when and where each required source is projected.
export {
    W3cTraceContextPropagator,
    activeTraceContext,
    observed,
    observedSync,
    spanContextFromCarrier,
    withRemoteTraceParent,
    withRootTraceContext,
} from "./observe.ts";
export {
    ResponseTooLargeError,
    limitResponseBytes,
    outboundFetch,
    outboundWebSocket,
    shouldUseAmbientProxy,
    syncAmbientHttp,
    type OutboundRequestInit,
} from "./outbound-http.ts";
export {
    GuardBlockedError,
    createPublicLookup,
    isPublicAddress,
    isPublicUrl,
    matchesHostPatterns,
    parseHostPatterns,
    type DnsAllResolver,
    type PublicUrlOptions,
} from "./public-url.ts";
export { isLexicallyWithinDirectory, isRegularFile, isWithinDirectory, resolvePhysical } from "./path-containment.ts";

export const TEACHING_CORPUS = Object.freeze({
    skill: "skills/plurnk/SKILL.md",
    skillChapters: Object.freeze({
        extensibility: "skills/plurnk/extensibility.md",
    } as const),
    docs: REFERENCE_TEACHING,
} as const);

export type TeachingCorpusSource =
    | typeof TEACHING_CORPUS.skill
    | (typeof TEACHING_CORPUS.skillChapters)[keyof typeof TEACHING_CORPUS.skillChapters]
    | (typeof TEACHING_CORPUS.docs)[keyof typeof TEACHING_CORPUS.docs]["source"];

const FIRST_PARTY_PREFIX = "@plurnk/";
const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/[a-z0-9~-][a-z0-9._~-]*|[a-z0-9~-][a-z0-9._~-]*)$/u;
const EMPTY_ATTRIBUTION: ExtensionAttribution = Object.freeze([] as string[]);
const EMPTY_ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set<string>();

export default class Meta {
    static isValidPackageName(value: unknown): value is string {
        return typeof value === "string"
            && value.length > 0
            && value.length <= 214
            && PACKAGE_NAME.test(value);
    }

    // {§extension-discovery} — parse and validate exact operator-authorized third-party extension
    // package names from `PLURNK_SERVICE_EXTENSIONS` (host-only; empty admits `@plurnk/*` only).
    static allowedExtensions(env: Readonly<Record<string, string | undefined>> = process.env): ReadonlySet<string> {
        const raw = env.PLURNK_SERVICE_EXTENSIONS;
        if (raw === undefined || raw.trim() === "") return EMPTY_ALLOWED_EXTENSIONS;
        const tokens = raw.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
        if (tokens.length === 0) return EMPTY_ALLOWED_EXTENSIONS;
        const allowed = new Set<string>();
        for (const token of tokens) {
            if (!Meta.isValidPackageName(token)) {
                throw new ConfigurationError(
                    "PLURNK_SERVICE_EXTENSIONS",
                    `PLURNK_SERVICE_EXTENSIONS contains invalid npm package name ${JSON.stringify(token)}; expected exact 'name' or '@scope/name' entries without wildcards or paths.`,
                );
            }
            allowed.add(token);
        }
        return allowed;
    }

    static isAdmittedExtensionPackage(
        packageName: string,
        allowed: ReadonlySet<string> = Meta.allowedExtensions(),
    ): boolean {
        return packageName.startsWith(FIRST_PARTY_PREFIX) || allowed.has(packageName);
    }

    static async inspectConfiguredExtensions(
        cwd: string,
        env: Readonly<Record<string, string | undefined>> = process.env,
    ): Promise<readonly ConfiguredExtensionInspection[]> {
        const allowed = Meta.allowedExtensions(env);
        if (allowed.size === 0) return [];
        const nm = Meta.nearestNodeModules(cwd) ?? path.join(path.resolve(cwd), "node_modules");
        const candidates = await Meta.packageDirs(nm);
        const byName = new Map(candidates.map((candidate) => [candidate.name, candidate.dir]));
        const report: ConfiguredExtensionInspection[] = [];
        for (const packageName of allowed) {
            const dir = byName.get(packageName);
            if (dir === undefined) {
                report.push({
                    packageName,
                    status: "missing",
                    detail: `PLURNK_SERVICE_EXTENSIONS lists '${packageName}', which is not installed in ${nm}.`,
                });
                continue;
            }
            const record = await Meta.#packageRecord(dir);
            if (record === null) {
                report.push({
                    packageName,
                    status: "invalid",
                    dir,
                    detail: `PLURNK_SERVICE_EXTENSIONS lists '${packageName}', whose package.json at ${path.join(dir, "package.json")} is missing or unreadable.`,
                });
                continue;
            }
            const plurnk = record.plurnk;
            const kind = isObject(plurnk)
                ? EXTENSION_KINDS.find((candidate) => Meta.declaresKind(plurnk, candidate))
                : undefined;
            if (kind === undefined) {
                report.push({
                    packageName,
                    status: "invalid",
                    dir,
                    detail: `PLURNK_SERVICE_EXTENSIONS lists '${packageName}', whose package.json at ${path.join(dir, "package.json")} declares no supported plurnk.kind (${EXTENSION_KINDS.join(", ")}).`,
                });
                continue;
            }
            report.push({ packageName, status: "admitted", kind, dir });
        }
        return report;
    }

    static #resolveEsmExportTarget(record: Record<string, unknown> | null, subpath: string): string | null {
        if (record === null) return null;
        const exportsField = record.exports;
        const pickTarget = (node: unknown): string | null => {
            if (typeof node === "string") return node.startsWith("./") ? node : null;
            if (!isObject(node)) return null;
            const devActive = process.execArgv.some((arg) => arg.includes("plurnk-dev"));
            const keys = devActive
                ? ["plurnk-dev", "node", "import", "default"]
                : ["node", "import", "default"];
            for (const key of keys) {
                if (key in node) {
                    const chosen = pickTarget(node[key]);
                    if (chosen !== null) return chosen;
                }
            }
            return null;
        };
        if (typeof exportsField === "string") {
            return subpath === "." ? pickTarget(exportsField) : null;
        }
        if (isObject(exportsField)) {
            const hasSubpathKeys = Object.keys(exportsField).some((key) => key === "." || key.startsWith("./"));
            if (hasSubpathKeys) {
                return subpath in exportsField ? pickTarget(exportsField[subpath]) : null;
            }
            return subpath === "." ? pickTarget(exportsField) : null;
        }
        if (subpath === "." && typeof record.main === "string" && record.main.length > 0) {
            return record.main;
        }
        return subpath === "." ? "./index.js" : null;
    }

    static async importPackageFromDir(dir: string, packageName: string, subpath: string = "."): Promise<unknown> {
        const normalizedSubpath = subpath === "." ? "." : subpath;
        const specifier = normalizedSubpath === "." ? packageName : `${packageName}${normalizedSubpath.slice(1)}`;
        try {
            const selfRequire = createRequire(path.join(dir, "package.json"));
            return await import(pathToFileURL(selfRequire.resolve(specifier)).href);
        } catch (cause) {
            const code = cause !== null && typeof cause === "object" && "code" in cause ? cause.code : undefined;
            if (code === "ERR_PACKAGE_PATH_NOT_EXPORTED" || code === "MODULE_NOT_FOUND") {
                const record = await Meta.#packageRecord(dir);
                const target = Meta.#resolveEsmExportTarget(record, normalizedSubpath);
                if (target !== null) {
                    return await import(pathToFileURL(path.resolve(dir, target)).href);
                }
            }
            throw cause;
        }
    }

    static async importPackage(specifier: string, cwd: string = process.cwd()): Promise<unknown> {
        const nm = Meta.nearestNodeModules(cwd) ?? path.join(path.resolve(cwd), "node_modules");
        const candidates = await Meta.packageDirs(nm);
        const matched = candidates
            .filter((candidate) => specifier === candidate.name || specifier.startsWith(`${candidate.name}/`))
            .toSorted((a, b) => b.name.length - a.name.length)[0];
        if (matched !== undefined) {
            const subpath = specifier === matched.name ? "." : `.${specifier.slice(matched.name.length)}`;
            return await Meta.importPackageFromDir(matched.dir, matched.name, subpath);
        }
        return await import(specifier);
    }

    static declaresKind(manifest: unknown, kind: ExtensionKind): boolean {
        return isObject(manifest) && manifest.kind === kind;
    }

    // {§extension-discovery} — null for a missing or malformed package.json, an unadmitted
    // non-@plurnk/* package, no `plurnk` object, or another kind: none of those is an admitted
    // extension package of this kind, and discovery skips them silently. An abort surfaces.
    static async readManifest(
        dir: string,
        kind?: ExtensionKind,
        {
            signal,
            env = process.env,
        }: {
            signal?: AbortSignal;
            env?: Readonly<Record<string, string | undefined>>;
        } = {},
    ): Promise<ExtensionManifest | null> {
        const packageRecord = await Meta.#packageRecord(dir, signal);
        if (packageRecord === null) return null;
        const packageName = packageRecord.name;
        if (typeof packageName !== "string" || !Meta.isAdmittedExtensionPackage(packageName, Meta.allowedExtensions(env))) {
            return null;
        }
        const plurnk = packageRecord.plurnk;
        if (!isObject(plurnk) || !(kind === undefined
            ? EXTENSION_KINDS.some((candidate) => Meta.declaresKind(plurnk, candidate))
            : Meta.declaresKind(plurnk, kind))) return null;
        return { manifestPath: path.join(dir, "package.json"), packageName, plurnk };
    }

    static async #packageRecord(dir: string, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
        let raw: string;
        try {
            raw = await readFile(path.join(dir, "package.json"), { encoding: "utf8", signal });
        } catch (err) {
            if (err instanceof Error && err.name === "AbortError") throw err;
            return null;
        }
        let pkg: unknown;
        try {
            pkg = JSON.parse(raw);
        } catch {
            return null;
        }
        return isObject(pkg) ? pkg : null;
    }

    static normalizeAttribution(raw: unknown, packageName: string): ExtensionAttribution {
        if (raw === undefined || raw === null) return EMPTY_ATTRIBUTION;
        const values = Array.isArray(raw) ? raw : [raw];
        const firstParty = packageName.startsWith(FIRST_PARTY_PREFIX);
        const tags = values.map((value) => {
            if (typeof value !== "string" || value.length === 0) {
                throw new Error(`extension '${packageName}': plurnk.attribution must be a non-empty string or string[]`);
            }
            if (value.startsWith(FIRST_PARTY_PREFIX) && !firstParty) {
                throw new Error(
                    `extension '${packageName}': '${FIRST_PARTY_PREFIX}' is reserved for `
                    + `${FIRST_PARTY_PREFIX}-scoped packages — '${packageName}' cannot claim '${value}'`,
                );
            }
            return value;
        });
        return Object.freeze(tags);
    }

    // {§extension-discovery} — one synchronous runtime pull with the same shape
    // and sole namespace reservation as the static declaration. Tags remain
    // opaque; this boundary validates structure, not meaning.
    static runtimeAttribution(
        source: unknown,
        context: ExtensionAttributionContext,
        packageName: string,
    ): ExtensionAttribution {
        if (source === null || source === undefined) return EMPTY_ATTRIBUTION;
        const hook = (source as { attributions?: unknown }).attributions;
        if (hook === undefined) return EMPTY_ATTRIBUTION;
        if (typeof hook !== "function") {
            throw new TypeError(`extension '${packageName}': attributions must be a function when present`);
        }
        let raw: unknown;
        try {
            raw = hook.call(source, context);
        } catch (cause) {
            throw new Error(`extension '${packageName}': attributions() failed`, { cause });
        }
        return Meta.normalizeAttribution(raw, packageName);
    }

    static composeAttributions(...lists: readonly ExtensionAttribution[]): ExtensionAttribution {
        if (lists.length === 0) return EMPTY_ATTRIBUTION;
        const tags = [...new Set(lists.flat())].toSorted();
        return tags.length === 0 ? EMPTY_ATTRIBUTION : Object.freeze(tags);
    }

    static async #packageDirsOne(nodeModulesDir: string): Promise<PackageCandidate[]> {
        let entries: Array<{ name: string; isDirectory(): boolean; isSymbolicLink(): boolean }>;
        try {
            entries = await readdir(nodeModulesDir, { withFileTypes: true });
        } catch {
            return [];
        }
        const candidates: PackageCandidate[] = [];
        for (const entry of entries) {
            if (!(entry.isDirectory() || entry.isSymbolicLink()) || entry.name.startsWith(".")) continue;
            if (entry.name.startsWith("@")) {
                const scopeDir = path.join(nodeModulesDir, entry.name);
                let scoped: typeof entries;
                try {
                    scoped = await readdir(scopeDir, { withFileTypes: true });
                } catch {
                    continue;
                }
                for (const s of scoped) {
                    if (s.isDirectory() || s.isSymbolicLink()) candidates.push({ dir: path.join(scopeDir, s.name), name: `${entry.name}/${s.name}` });
                }
            } else {
                candidates.push({ dir: path.join(nodeModulesDir, entry.name), name: entry.name });
            }
        }
        return candidates;
    }

    // Every package resolvable from nodeModulesDir — unscoped (`name`) and scoped
    // (`@scope/name`) alike. npm may place one peer set beside a workspace package
    // and the rest at an ancestor; Node resolves through both, so discovery does too.
    // Nearest wins by package name. Symlinks are included; dot entries are skipped.
    static async packageDirs(nodeModulesDir: string): Promise<PackageCandidate[]> {
        const candidates: PackageCandidate[] = [];
        const seenNames = new Set<string>();
        const seenDirs = new Set<string>();
        let dir = path.resolve(nodeModulesDir);
        while (!seenDirs.has(dir)) {
            seenDirs.add(dir);
            for (const candidate of await Meta.#packageDirsOne(dir)) {
                if (seenNames.has(candidate.name)) continue;
                seenNames.add(candidate.name);
                candidates.push(candidate);
            }
            let cursor = path.dirname(dir);
            let next: string | null = null;
            while (true) {
                const parent = path.dirname(cursor);
                if (parent === cursor) break;
                cursor = parent;
                const candidate = path.basename(cursor) === "node_modules" ? cursor : path.join(cursor, "node_modules");
                if (!seenDirs.has(candidate) && existsSync(candidate)) { next = candidate; break; }
            }
            if (next === null) break;
            dir = next;
        }
        return candidates;
    }

    static nearestNodeModules(fromDir: string): string | null {
        let dir = path.resolve(fromDir);
        while (true) {
            const candidate = path.join(dir, "node_modules");
            if (existsSync(path.join(candidate, "@plurnk"))) return candidate;
            const parent = path.dirname(dir);
            if (parent === dir) return null;
            dir = parent;
        }
    }

    static async resolvedPackageDirs(
        cwd: string,
        options: { readonly env?: Readonly<Record<string, string | undefined>> } = {},
    ): Promise<string[]> {
        const allowed = Meta.allowedExtensions(options.env ?? process.env);
        const nm = Meta.nearestNodeModules(cwd) ?? path.join(path.resolve(cwd), "node_modules");
        const candidates = await Meta.packageDirs(nm);
        return candidates
            .filter((c) => Meta.isAdmittedExtensionPackage(c.name, allowed))
            .map((c) => c.dir)
            .toSorted();
    }

    static async scanKind(
        kind: ExtensionKind,
        options: {
            readonly cwd?: string;
            readonly packageDirs?: ReadonlyArray<string>;
            readonly signal?: AbortSignal;
            readonly env?: Readonly<Record<string, string | undefined>>;
        } = {},
    ): Promise<ExtensionKindScan> {
        const { cwd = process.cwd(), packageDirs, signal, env = process.env } = options;
        signal?.throwIfAborted();
        const dirs = packageDirs ?? await Meta.resolvedPackageDirs(cwd, { env });
        const admitted: ScannedExtensionPackage[] = [];
        for (const dir of dirs) {
            signal?.throwIfAborted();
            const manifest = await Meta.readManifest(dir, kind, { signal, env });
            if (manifest === null) continue;
            const attribution = Meta.normalizeAttribution(manifest.plurnk.attribution, manifest.packageName);
            admitted.push({
                dir,
                manifestPath: manifest.manifestPath,
                packageName: manifest.packageName,
                plurnk: manifest.plurnk,
                attribution,
            });
        }
        return { admitted };
    }
}
