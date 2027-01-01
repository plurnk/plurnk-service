// {§tools-resource-materialization} — file membership as one workspace Functionality family. The model, the
// client, and the operator learn one surface ({§functionality-coordinator})
// for what the model may see, exactly as they do for skills and MCP servers. A definition is one
// shell-path glob, `!glob` excludes, and the glob is the definition's identity
// ({§functionality-replacement}): `add` names globs; enable, disable and remove name one. Definitions
// are workspace desired state and the membership overlay is their projection ({§tools-resource-materialization})
// — the one truth every session sees ({§membership}).
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { errnoCode, PathSyntax, isRecord, type FunctionalityCandidate, type FunctionalityDefinitionSource, type FunctionalityDiscoverPage, type FunctionalityDiscoverQuery, type FunctionalityFamilyHandle, type FunctionalityIdentity, type FunctionalityOrigin, type JsonSchema, type FunctionalityAdmission, type FunctionalityCaller, type FunctionalityOutcome, type FunctionalityPreparation, type FunctionalityPrepared, type FunctionalityServiceDefinition } from "@plurnk/plurnk-contracts";
import { FunctionalityResourceFacet, type RuntimeSchemeFacet } from "@plurnk/plurnk-schemes";
import type { Db } from "../sql/Db.ts";
import { ConfigurationError, Knob } from "@plurnk/plurnk-meta";
import type Engine from "../loop/Engine.ts";
import GitMembership, { type OverlayResolution, type OverlayRow } from "../schemes/git-membership.ts";
import {
    MEMBERS_FAMILY,
    MEMBERS_OWNER,
    gitInnerPattern,
    governingRuleOf,
    isExclusion,
    isGitRule,
    keyPattern,
    outsideRoot,
    patternOf,
    rowOf,
    serviceMembers,
    validateMembersGlobSyntax,
    type MembersDefinition,
} from "../schemes/members-rules.ts";
import ProjectRootPolicy, { type ParsedProjectRootPolicy } from "../config/ProjectRootPolicy.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import PathGlob from "../sql/PathGlob.ts";
import Paths from "../Paths.ts";
import type { FunctionalityAddressing, FunctionalityAdapter, FunctionalityDiscovery } from "@plurnk/plurnk-modules";

export { serviceMembers };

// {§functionality-replacement} — the glob is the alias: one line, no surrounding whitespace.
const GLOB = /^\S(?:[^\n]*\S)?$/u;
const sampleSize = (): number => Knob.integer("PLURNK_SERVICE_MEMBERS_SAMPLE", 0);

// What a preparation commits: the overlay rows its definitions project, for the workspace they belong to.
interface MembersSnapshot {
    readonly workspaceId: number;
    readonly rows: readonly OverlayRow[];
}
// What one definition resolved to on disk: the members it admits or removes, and — for a model's
// inclusion — the matches the repository's ignore rules refused.
type MembersResolution = {
    readonly effect: "include" | "exclude";
    readonly pattern: string;
    readonly matched: number;
    readonly files: readonly string[];
    readonly ignored: number;
};

const GLOB_DESCRIPTION = "A path, directory, or shell-path glob relative to the project root (`docs/**`, `*.md`, `../shared`) or `git:**` / `git:<dir>/**` for tracked Git files (attaching a Git repository directory resolves via `git ls-files`). A leading `!` excludes matching members; an exclusion wins over every inclusion.";

// {§functionality-replacement} — what `add` takes: the globs, each one definition.
const ADD: JsonSchema = Object.freeze({
    type: "object",
    additionalProperties: false,
    required: ["files"],
    properties: {
        files: {
            type: "array",
            minItems: 1,
            items: { type: "string", minLength: 1, description: GLOB_DESCRIPTION },
            description: "The globs to add; each is one definition.",
        },
    },
});

// What enable, disable and remove take: one definition's glob, as `list` shows it.
const SELECT: JsonSchema = Object.freeze({
    type: "object",
    additionalProperties: false,
    required: ["file"],
    properties: {
        file: { type: "string", minLength: 1, description: "The glob of one definition, as `list` shows it." },
    },
});

// The exact definition the coordinator persists. Provenance is the coordinator's truth, never the
// caller's claim: `admit` stamps it from the caller.
const DEFINITION: JsonSchema = Object.freeze({
    type: "object",
    additionalProperties: false,
    required: ["glob"],
    properties: {
        glob: { type: "string", minLength: 1, description: GLOB_DESCRIPTION },
        provenance: {
            type: "object",
            readOnly: true,
            additionalProperties: false,
            required: ["kind"],
            properties: {
                kind: { enum: ["host-configuration", "client-action", "model-proposal"] },
            },
        },
    },
});

const refuse = (
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
): OperationFailureError => new OperationFailureError(
    Results.failure("members:functionality", code, status, detail, {}, { family: MEMBERS_FAMILY, retryable: false, ...extensions }),
);

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;
const sample = (paths: readonly string[], limit = sampleSize()): string => (
    paths.length === 0 || limit <= 0 ? "" : `: ${paths.slice(0, limit).join(", ")}${paths.length > limit ? ", …" : ""}`
);

const resolutionOf = (definition: MembersDefinition, overlay: OverlayResolution | null): MembersResolution => {
    const { effect, glob: pattern } = rowOf(definition, overlay?.root ?? null);
    if (overlay === null) return { effect, pattern, matched: 0, files: [], ignored: 0 };
    if (effect === "exclude") {
        const files = overlay.excluded.filter((path) => PathGlob.matches(path, pattern));
        return { effect, pattern, matched: files.length, files: files.slice(0, sampleSize()), ignored: 0 };
    }
    const members = new Set(overlay.members);
    const files = (overlay.scans.get(pattern) ?? []).filter((path) => members.has(path));
    const ignored = isGitRule(pattern)
        ? 0
        : overlay.masked.filter((path) => PathGlob.matches(path, pattern)).length;
    return { effect, pattern, matched: files.length, files: files.slice(0, sampleSize()), ignored };
};

// {§tools-resource-materialization} — a definition's document is named by its glob, percent-encoded as one path
// segment: RFC 3986 unreserved characters and parentheses stay literal, everything else is `%XX`.
export const documentName = (glob: string): string =>
    encodeURIComponent(glob).replace(/[!'*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

// {§tools-resource-materialization} — each enabled definition is one generated document under
// `plurnk:///members/`: what the glob is, whose it is, and what it resolved to.
const membersDocument = (
    definition: MembersDefinition,
    resolution: MembersResolution,
    origin: FunctionalityOrigin,
): { pathname: string; content: string } => {
    const noun = resolution.effect === "exclude" ? "member" : "file";
    const ignored = resolution.ignored > 0 ? ` (${count(resolution.ignored, "match")} ignored)` : "";
    const kind = definition.provenance?.kind ?? "client-action";
    const listed = resolution.files.map((file) => `\`${file}\``).join(", ") + (resolution.matched > resolution.files.length ? ", …" : "");
    return {
        pathname: `/members/${documentName(definition.glob)}.md`,
        content: [
            `# \`${definition.glob}\``,
            "",
            "## Summary",
            "",
            `${resolution.effect} \`${resolution.pattern}\` → ${count(resolution.matched, noun)}${ignored}`,
            "",
            "| Field | Value |",
            "| --- | --- |",
            `| glob | \`${definition.glob}\` |`,
            `| origin | ${origin} |`,
            `| provenance | ${kind} |`,
            ...(resolution.files.length === 0 ? [] : ["", `${resolution.effect === "exclude" ? "Excluded" : "Included"}: ${listed}`]),
            "",
        ].join("\n"),
    };
};

const isFile = async (path: string): Promise<boolean> => {
    try {
        return (await stat(path)).isFile();
    } catch (cause) {
        if (errnoCode(cause) === "ENOENT") return false;
        throw cause;
    }
};

const isDirectory = async (path: string): Promise<boolean> => {
    try {
        return (await stat(path)).isDirectory();
    } catch (cause) {
        const code = errnoCode(cause);
        if (code === "ENOENT" || code === "ENOTDIR") return false;
        throw cause;
    }
};

const canonicalizeDirectoryGlob = async (rawGlob: string, root: string | null): Promise<string> => {
    const trimmed = rawGlob.trim();
    const excl = isExclusion(trimmed);
    const prefix = excl ? "!" : "";
    const rawPattern = patternOf(trimmed);
    if (rawPattern.length === 0) return trimmed;
    if (!excl && isGitRule(rawPattern)) {
        const inner = gitInnerPattern(rawPattern).trim();
        if (inner.length === 0) return "git:";
        if (inner === "." || inner === "./" || inner === "**") return "git:**";
        if (inner.endsWith("/")) {
            const stripped = inner.replace(/\/+$/u, "");
            if (stripped.length === 0 || stripped === ".") return "git:**";
            if (!PathSyntax.hasGlob(stripped)) {
                const canonical = keyPattern(stripped, root);
                return canonical === "." || canonical.length === 0 ? "git:**" : `git:${canonical}/**`;
            }
            return `git:${inner}`;
        }
        if (root !== null && !PathSyntax.hasGlob(inner)) {
            const canonical = keyPattern(inner, root);
            if (canonical === "." || canonical.length === 0) return "git:**";
            if (await isDirectory(resolve(root, canonical))) {
                return `git:${canonical}/**`;
            }
        }
        return keyPattern(`git:${inner}`, root);
    }
    if (rawPattern === "." || rawPattern === "./") return `${prefix}**`;
    if (rawPattern.endsWith("/")) {
        const stripped = rawPattern.replace(/\/+$/u, "");
        if (stripped.length === 0 || stripped === ".") return `${prefix}**`;
        if (!PathSyntax.hasGlob(stripped)) {
            const canonical = keyPattern(stripped, root);
            return canonical === "." || canonical.length === 0 ? `${prefix}**` : `${prefix}${canonical}/**`;
        }
        return trimmed;
    }
    if (root !== null && !PathSyntax.hasGlob(rawPattern)) {
        const canonical = keyPattern(rawPattern, root);
        if (canonical === "." || canonical.length === 0) return `${prefix}**`;
        if (await isDirectory(resolve(root, canonical))) {
            return `${prefix}${canonical}/**`;
        }
    }
    return trimmed;
};

const subtreePrefixOfGlob = (glob: string, root: string | null): string | null => {
    if (isExclusion(glob)) return null;
    const raw = patternOf(glob);
    const git = isGitRule(raw);
    const unwrapped = git ? gitInnerPattern(raw) : raw;
    const canonical = keyPattern(unwrapped, root);
    if (canonical === "**") return git ? null : "";
    if (canonical.endsWith("/**")) {
        const prefix = canonical.slice(0, -3);
        if (!PathSyntax.hasGlob(prefix)) return prefix;
    }
    return null;
};

const isAliasInSubtree = (alias: string, prefix: string, root: string | null): boolean => {
    if (isGitRule(patternOf(alias))) return false;
    const canonical = keyPattern(patternOf(alias), root);
    if (prefix === "") {
        return !outsideRoot(canonical);
    }
    return canonical === prefix || canonical.startsWith(`${prefix}/`);
};

const SCHEME_OWNER = "members:resource";

const globOfPathname = (pathname: string): string | null => {
    const raw = pathname.replace(/^\//u, "");
    if (raw.length === 0) return null;
    try {
        return decodeURIComponent(raw);
    } catch {
        return null;
    }
};

class MembersResources extends FunctionalityResourceFacet {
    constructor(handle: () => FunctionalityFamilyHandle) {
        super({
            owner: SCHEME_OWNER,
            scheme: MEMBERS_FAMILY,
            handle,
            manifest: {
                writableBy: ["model", "client"],
            },
            claims: () => true,
            aliasFromPathname: globOfPathname,
            pathnameOfAlias: (glob) => `/${encodeURIComponent(glob)}`,
            authorityDetail: "Members resources use an empty authority.",
            notFoundDetail: "The members resource does not exist.",
            wholeEditDetail: "One edit adds one members glob, whole.",
            wholeKillDetail: "kill retires the whole members definition.",
            invalidTarget: {
                code: "target-required",
                detail: "The operation needs a members:///<glob> target.",
            },
            toEditInvocation: (file) => ({ verb: "add", params: { files: [file] } }),
            selectParams: (file) => ({ file }),
        });
    }
}

export default class MembersFunctionality implements FunctionalityAdapter<never, RuntimeSchemeFacet, MembersDefinition, MembersSnapshot> {
    readonly scheme: RuntimeSchemeFacet | undefined;
    readonly family = MEMBERS_FAMILY;
    readonly namespaceOwner = MEMBERS_OWNER;
    readonly scopes = ["workspace"] as const;
    readonly summary = "List or manage file membership (`members:///<glob>`).";
    readonly definitionSchema = DEFINITION;
    readonly aliasPattern = GLOB;
    readonly addressing: FunctionalityAddressing = {
        add: ADD,
        select: SELECT,
        alias: (input) => {
            if (!isRecord(input) || typeof input.file !== "string") throw new TypeError("A members select names its file.");
            return input.file.trim();
        },
    };
    readonly example = { files: ["docs/**"] };
    readonly docsDir = Paths.packageRoot;
    readonly discovery: FunctionalityDiscovery = {
        inputs: ["query"],
        details: "A path answers why it is or is not visible — tracked, included by which pattern, a creation record, excluded by which `!glob`, ignored, untracked, or absent. A glob (or `!glob`) previews what `add` would include or exclude. Names only; nothing is added.",
    };
    readonly #db: Db;
    readonly #engine: () => Engine;
    readonly #env: NodeJS.ProcessEnv;
    readonly #home: string | undefined;

    constructor({ db, engine, environ = process.env, home, handle }: { db: Db; engine: () => Engine; environ?: NodeJS.ProcessEnv; home?: string; handle?: () => FunctionalityFamilyHandle }) {
        this.#db = db;
        this.#engine = engine;
        this.#env = environ;
        this.#home = home;
        this.scheme = handle === undefined ? undefined : new MembersResources(handle);
    }

    #rootPolicy(): ParsedProjectRootPolicy {
        try {
            return ProjectRootPolicy.parse(this.#env, this.#home);
        } catch (cause) {
            if (cause instanceof ConfigurationError) {
                throw new OperationFailureError(Results.configurationFailure(cause), { cause });
            }
            throw cause;
        }
    }

    async available(identity?: FunctionalityIdentity): Promise<readonly FunctionalityServiceDefinition<MembersDefinition>[]> {
        const host = serviceMembers(this.#env);
        if (identity === undefined || identity.scope === "service") {
            return host;
        }
        const createRows = await this.#db.crud_list_create_workspace_constraints.all<{ glob: string }>({
            workspace_id: identity.workspaceId,
        });
        if (createRows.length === 0) return host;
        const hostAliases = new Set(host.map((entry) => entry.alias));
        const createdDefs: FunctionalityServiceDefinition<MembersDefinition>[] = [];
        for (const { glob } of createRows) {
            const alias = PathGlob.escape(glob);
            if (hostAliases.has(alias)) continue;
            createdDefs.push({
                alias,
                origin: "workspace",
                enabled: true,
                definition: { glob: alias, provenance: { kind: "model-proposal" } },
            });
        }
        return [...host, ...createdDefs];
    }

    // Introspection, never a catalog: a path answers why it is or is not visible; a glob previews
    // what `add` would resolve to. Names only, never content.
    async discover(query: FunctionalityDiscoverQuery, identity: FunctionalityIdentity): Promise<FunctionalityDiscoverPage> {
        if (identity.scope === "service") {
            throw refuse("scope-unsupported", 400, "Members is workspace-scoped.", { retryable: false });
        }
        const rootPolicy = this.#rootPolicy();
        if (rootPolicy.mode === "none") {
            throw refuse("project-root-forbidden", 403, "File membership is disabled while project roots are forbidden by operator policy.", {});
        }
        const raw = query.query!;
        const trimmed = raw.trim();
        if (patternOf(trimmed).length === 0) {
            throw refuse("query-invalid", 400, `'${raw}' names no path or pattern.`, {
                recovery: "Supply a path such as `docs/guide.md` or a pattern such as `docs/**`.",
            });
        }
        const syntax = validateMembersGlobSyntax(trimmed);
        if (!syntax.ok) {
            throw refuse("query-invalid", 400, syntax.detail, { recovery: syntax.recovery });
        }
        const overlay = await GitMembership.resolveOverlay(this.#db, identity.workspaceId, undefined, undefined);
        if (overlay === null) {
            throw refuse("headless", 409, "The workspace has no project root, so there are no file members.", {});
        }
        const glob = await canonicalizeDirectoryGlob(trimmed, overlay.root);
        if (rootPolicy.mode === "confined") {
            const pattern = keyPattern(patternOf(glob), overlay.root);
            const confinedTarget = isGitRule(pattern) ? gitInnerPattern(pattern) : pattern;
            const staticPrefix = ProjectRootPolicy.staticPrefixOfGlob(confinedTarget);
            if (
                outsideRoot(pattern)
                || (staticPrefix.length > 0 && !(await ProjectRootPolicy.isWithinDirectory(overlay.root, resolve(overlay.root, staticPrefix))))
            ) {
                throw refuse("members-confined", 403, `Operator policy confines file membership to the workspace project root; '${trimmed}' resolves outside it.`, {
                    glob: trimmed,
                });
            }
        }
        const previewLimit = query.limit ?? sampleSize();
        const candidate = isExclusion(glob) || isGitRule(glob) || PathSyntax.hasGlob(glob)
            ? await this.#preview(glob, overlay, identity.workspaceId, previewLimit)
            : await this.#verdict(keyPattern(glob, overlay.root), overlay, identity.workspaceId);
        return { candidates: [candidate], total: 1 };
    }

    async #preview(glob: string, overlay: OverlayResolution, workspaceId: number, previewLimit: number): Promise<FunctionalityCandidate> {
        const pattern = keyPattern(patternOf(glob), overlay.root);
        const candidate = { alias: glob, definition: { glob }, provenance: { kind: "preview", source: glob } };
        if (isExclusion(glob)) {
            const excluded = overlay.members.filter((path) => PathGlob.matches(path, pattern)).toSorted();
            return {
                ...candidate,
                summary: `would exclude ${count(excluded.length, "member")}${sample(excluded, previewLimit)}`,
                detail: {
                    kind: "preview",
                    effect: "exclude",
                    pattern,
                    matched: excluded.length,
                    fresh: excluded.length,
                    alreadyMembers: 0,
                    ignored: 0,
                    files: excluded.slice(0, previewLimit),
                },
            };
        }
        const preview = await GitMembership.previewPattern(this.#db, workspaceId, overlay.root, pattern, undefined);
        const matched = preview.files.toSorted();
        const members = new Set(overlay.members);
        const fresh = matched.filter((path) => !members.has(path));
        const ignored = preview.resolution === "git"
            ? new Set<string>()
            : await GitMembership.ignoredSubset(this.#db, workspaceId, fresh, undefined);
        const repoLabel = preview.repository !== null ? ` of '${preview.repository}'` : "";
        const summary = preview.resolution === "git"
            ? `would include ${count(fresh.length, "file")} via git ls-files${repoLabel} (${matched.length - fresh.length} already members; .gitignore respected)${sample(fresh, previewLimit)}`
            : `would include ${count(fresh.length, "file")} (${matched.length - fresh.length} already members, ${ignored.size} gitignored)${sample(fresh, previewLimit)}`;
        return {
            ...candidate,
            summary,
            detail: {
                kind: "preview",
                effect: "include",
                pattern,
                resolution: preview.resolution,
                ...(preview.repository !== null ? { repository: preview.repository } : {}),
                matched: matched.length,
                fresh: fresh.length,
                alreadyMembers: matched.length - fresh.length,
                ignored: ignored.size,
                files: fresh.slice(0, previewLimit),
                ...(fresh.length === 0 && matched.length > 0 ? { matchedFiles: matched.slice(0, previewLimit) } : {}),
            },
        };
    }

    async #verdict(key: string, overlay: OverlayResolution, workspaceId: number): Promise<FunctionalityCandidate> {
        const candidate = { alias: key, definition: { glob: key } };
        if (!(await isFile(resolve(overlay.root, key)))) {
            return {
                ...candidate,
                provenance: { kind: "absent", source: key },
                summary: "absent — no such file under the project root",
                detail: { kind: "verdict", verdict: "absent", path: key, matched: 0, fresh: 0, alreadyMembers: 0, ignored: 0, files: [] },
            };
        }
        if (overlay.members.includes(key)) {
            const createRows = await this.#db.crud_list_create_workspace_constraints.all<{ glob: string }>({
                workspace_id: workspaceId,
            });
            const creationKeys = new Set(createRows.map((r) => r.glob));
            const rule = governingRuleOf(key, overlay.scans, overlay.tracked, creationKeys);
            const via = isGitRule(rule)
                ? `tracked by git (\`${rule}\`)`
                : `included by \`${rule}\``;
            return {
                ...candidate,
                provenance: { kind: "member", source: key },
                summary: `member — ${via}`,
                detail: { kind: "verdict", verdict: "member", path: key, matched: 1, fresh: 0, alreadyMembers: 1, ignored: 0, files: [key], rule },
            };
        }
        const exclusion = overlay.excludeGlobs.find((pattern) => PathGlob.matches(key, pattern));
        if (exclusion !== undefined) {
            return {
                ...candidate,
                provenance: { kind: "excluded", source: key },
                summary: `not a member — excluded by \`!${exclusion}\`; only the user can lift it`,
                detail: { kind: "verdict", verdict: "excluded", path: key, matched: 1, fresh: 0, alreadyMembers: 0, ignored: 0, files: [key] },
            };
        }
        const ignoredBy = await GitMembership.ignoreSource(this.#db, workspaceId, key, undefined);
        if (ignoredBy !== null) {
            return {
                ...candidate,
                provenance: { kind: "ignored", source: key },
                // {§membership}
                summary: `not a member — git ignores it (\`${ignoredBy.file}\` line ${ignoredBy.line}); add this definition to include it`,
                detail: { kind: "verdict", verdict: "ignored", path: key, matched: 1, fresh: 1, alreadyMembers: 0, ignored: 1, files: [key] },
            };
        }
        const externalRepo = await GitMembership.externalTrackedRepository(this.#db, workspaceId, key, undefined);
        if (externalRepo !== null) {
            const repoGlob = `${externalRepo.repoRel}/**`;
            return {
                alias: repoGlob,
                definition: { glob: repoGlob },
                provenance: { kind: "candidate", source: key },
                summary: `not a member — tracked by git repository '${externalRepo.repoRel}'; add '${repoGlob}' to attach the repository, or '${key}' for this file alone`,
                detail: {
                    kind: "verdict",
                    verdict: "candidate",
                    path: key,
                    repository: externalRepo.repoRel,
                    trackedByRepository: true,
                    matched: 1,
                    fresh: 1,
                    alreadyMembers: 0,
                    ignored: 0,
                    files: [key],
                },
            };
        }
        return {
            ...candidate,
            provenance: { kind: "candidate", source: key },
            summary: "not a member — untracked; add this definition to include it",
            detail: { kind: "verdict", verdict: "candidate", path: key, matched: 1, fresh: 1, alreadyMembers: 0, ignored: 0, files: [key] },
        };
    }

    // {§functionality-replacement} — every glob the body names is admitted, or none is: a bare `!`
    // or a glob outside a confined project root refuses the whole add. The same glob twice is one definition.
    async admit(input: unknown, identity: FunctionalityIdentity, caller: FunctionalityCaller = "action"): Promise<readonly FunctionalityAdmission<MembersDefinition>[]> {
        if (!isRecord(input) || !Array.isArray(input.files) || !input.files.every((file): file is string => typeof file === "string")) {
            throw new TypeError("A members add names its files.");
        }
        const { files } = input;
        const rootPolicy = this.#rootPolicy();
        if (rootPolicy.mode === "none") {
            throw refuse("project-root-forbidden", 403, "File membership is disabled while project roots are forbidden by operator policy.", {});
        }
        if (identity.scope === "service") {
            throw refuse("scope-unsupported", 400, "Members is workspace-scoped.", { retryable: false });
        }
        const root = await GitMembership.workspaceRoot(this.#db, identity.workspaceId);
        if (rootPolicy.mode === "confined") {
            if (root === null) {
                throw refuse("members-confined", 403, "File membership requires a confined workspace project root.", {});
            }
            if (!(await ProjectRootPolicy.isWithinDirectory(rootPolicy.base, root))) {
                throw refuse("project-root-confined", 403, "The workspace project root is outside the operator-permitted directory.", {});
            }
        }
        const admitted = new Map<string, FunctionalityAdmission<MembersDefinition>>();
        for (const raw of files) {
            const trimmed = raw.trim();
            const syntax = validateMembersGlobSyntax(trimmed);
            if (!syntax.ok) {
                throw refuse("definition-invalid", 400, syntax.detail, {
                    recovery: syntax.recovery,
                });
            }
            const glob = await canonicalizeDirectoryGlob(trimmed, root);
            const pattern = patternOf(glob);
            if (rootPolicy.mode === "confined" && root !== null) {
                const canonical = keyPattern(pattern, root);
                const confinedTarget = isGitRule(canonical) ? gitInnerPattern(canonical) : canonical;
                const staticPrefix = ProjectRootPolicy.staticPrefixOfGlob(confinedTarget);
                if (
                    outsideRoot(canonical)
                    || (staticPrefix.length > 0 && !(await ProjectRootPolicy.isWithinDirectory(root, resolve(root, staticPrefix))))
                ) {
                    throw refuse("members-confined", 403, `Operator policy confines file membership to the workspace project root; '${trimmed}' resolves outside it.`, {
                        glob: trimmed,
                        recovery: "Name a path or glob inside the workspace project root.",
                    });
                }
            }
            const isClient = caller === "action" || identity.writer === "client" || identity.writer === "_plurnk";
            admitted.set(glob, {
                alias: glob,
                definition: {
                    glob,
                    provenance: { kind: isClient ? "client-action" : "model-proposal" },
                } satisfies MembersDefinition,
            });
        }
        return [...admitted.values()];
    }

    // {§membership-auto-add} — host- and client-authored `!glob` exclusions cannot be lifted by model mutations.
    assertOperationAllowed(
        verb: "add" | "replace" | "enable" | "disable" | "remove",
        alias: string,
        current: { readonly origin: FunctionalityOrigin; readonly definition: MembersDefinition; readonly enabled: boolean } | undefined,
    ): void {
        if ((verb === "disable" || verb === "remove") && current !== undefined && isExclusion(alias)) {
            const kind = current.definition.provenance?.kind;
            if (current.origin === "host" || kind === "host-configuration" || kind === "client-action") {
                throw refuse(
                    "exclusion-client-protected",
                    403,
                    `Members exclusion '${alias}' is configured by user or host policy; model '${verb}' was refused.`,
                    { alias },
                );
            }
        }
    }

    async coalescedOnAdd(
        admittedAliases: readonly string[],
        definitions: Readonly<Record<string, { readonly origin: FunctionalityOrigin; readonly definition?: object; readonly enabled: boolean }>>,
        identity: FunctionalityIdentity,
    ): Promise<readonly string[]> {
        if (identity.scope === "service") return [];
        const root = await GitMembership.workspaceRoot(this.#db, identity.workspaceId);
        const dirGlobs = admittedAliases
            .filter((alias) => subtreePrefixOfGlob(alias, root) !== null)
            .map((alias) => {
                const raw = patternOf(alias);
                return keyPattern(isGitRule(raw) ? gitInnerPattern(raw) : raw, root);
            });
        const admittedSet = new Set(admittedAliases);
        const retired: string[] = [];
        if (dirGlobs.length > 0) {
            for (const [alias, record] of Object.entries(definitions)) {
                if (admittedSet.has(alias) || record.origin !== "workspace" || isExclusion(alias)) continue;
                const provenance = isRecord(record.definition) && isRecord(record.definition.provenance)
                    ? record.definition.provenance.kind
                    : undefined;
                if (provenance !== "model-proposal") continue;
                const canonical = keyPattern(patternOf(alias), root);
                if (PathSyntax.hasGlob(canonical)) continue;
                if (dirGlobs.some((dirGlob) => PathGlob.matches(canonical, dirGlob))) {
                    retired.push(alias);
                }
            }
        }
        const createRows = await this.#db.crud_list_create_workspace_constraints.all<{ glob: string }>({
            workspace_id: identity.workspaceId,
        });
        if (createRows.length > 0) {
            const retiredCreates = createRows
                .map(({ glob }) => glob)
                .filter((glob) => {
                    const escaped = PathGlob.escape(glob);
                    if (admittedSet.has(glob) || admittedSet.has(escaped)) return true;
                    const canonical = keyPattern(glob, root);
                    return !PathSyntax.hasGlob(canonical) && dirGlobs.some((dirGlob) => PathGlob.matches(canonical, dirGlob));
                });
            if (retiredCreates.length > 0) {
                await this.#db.crud_delete_create_workspace_constraints.run({
                    workspace_id: identity.workspaceId,
                    globs: JSON.stringify(retiredCreates),
                });
            }
        }
        return retired;
    }

    async resolveSelection(
        verb: "enable" | "disable" | "remove",
        rawAlias: string,
        identity: FunctionalityIdentity,
        effective: ReadonlyMap<string, { readonly origin: FunctionalityOrigin; readonly definition: object; readonly enabled: boolean }>,
    ): Promise<readonly string[]> {
        if (identity.scope === "service") return [rawAlias];
        const root = await GitMembership.workspaceRoot(this.#db, identity.workspaceId);
        const canonical = await canonicalizeDirectoryGlob(rawAlias, root);
        if (verb === "enable" || verb === "disable") {
            if (effective.has(rawAlias)) return [rawAlias];
            if (effective.has(canonical)) return [canonical];
            return [canonical];
        }
        const subtreePrefix = subtreePrefixOfGlob(canonical, root);
        if (subtreePrefix === null) {
            if (effective.has(rawAlias)) return [rawAlias];
            if (effective.has(canonical)) return [canonical];
            return [];
        }
        const matchedAll: string[] = [];
        const matchedWorkspace: string[] = [];
        for (const [alias, entry] of effective) {
            if (alias === rawAlias || alias === canonical || isAliasInSubtree(alias, subtreePrefix, root)) {
                matchedAll.push(alias);
                if (entry.origin === "workspace") matchedWorkspace.push(alias);
            }
        }
        if (matchedWorkspace.length > 0) {
            return matchedWorkspace;
        }
        if (matchedAll.length > 0) {
            const direct = matchedAll.find((alias) => alias === rawAlias || alias === canonical);
            if (direct !== undefined) return [direct];
        }
        const createRows = await this.#db.crud_list_create_workspace_constraints.all<{ glob: string }>({
            workspace_id: identity.workspaceId,
        });
        const hasCreateInSubtree = createRows.some(({ glob }) => isAliasInSubtree(glob, subtreePrefix, root));
        if (hasCreateInSubtree) {
            return [canonical];
        }
        return [];
    }

    async forget(definition: FunctionalityDefinitionSource<MembersDefinition>, identity: FunctionalityIdentity): Promise<void> {
        if (identity.scope === "service") return;
        const root = await GitMembership.workspaceRoot(this.#db, identity.workspaceId);
        const subtreePrefix = subtreePrefixOfGlob(definition.alias, root);
        if (subtreePrefix === null) {
            const canonical = keyPattern(patternOf(definition.alias), root);
            if (!isExclusion(definition.alias)) {
                const createRows = await this.#db.crud_list_create_workspace_constraints.all<{ glob: string }>({
                    workspace_id: identity.workspaceId,
                });
                const matching = createRows
                    .map(({ glob }) => glob)
                    .filter((glob) => glob === canonical || PathGlob.escape(glob) === canonical || PathGlob.escape(glob) === definition.alias);
                if (matching.length > 0) {
                    await this.#db.crud_delete_create_workspace_constraints.run({
                        workspace_id: identity.workspaceId,
                        globs: JSON.stringify(matching),
                    });
                }
            }
            return;
        }
        const createRows = await this.#db.crud_list_create_workspace_constraints.all<{ glob: string }>({
            workspace_id: identity.workspaceId,
        });
        const matchingCreates = createRows
            .map(({ glob }) => glob)
            .filter((glob) => isAliasInSubtree(glob, subtreePrefix, root));
        if (matchingCreates.length > 0) {
            await this.#db.crud_delete_create_workspace_constraints.run({
                workspace_id: identity.workspaceId,
                globs: JSON.stringify(matchingCreates),
            });
        }
    }

    // {§tools-resource-materialization} — project this workspace's enabled definitions:
    // inclusions union, an exclusion wins in resolution, and a
    // human-authored row outranks a model-proposed row for the same pattern. Each definition's
    // outcome carries what it resolved to, so the model sees what its glob did.
    async prepare(preparation: FunctionalityPreparation<MembersDefinition, MembersSnapshot>): Promise<FunctionalityPrepared<never, MembersSnapshot>> {
        preparation.signal.throwIfAborted();
        const { workspaceId, enabled } = preparation;
        const rows = enabled.size === 0 ? [] : this.#projection(enabled, await GitMembership.workspaceRoot(this.#db, workspaceId));
        const outcomes = new Map<string, FunctionalityOutcome>();
        const documents: Array<{ pathname: string; content: string }> = [];
        if (enabled.size > 0) {
            const overlay = await GitMembership.resolveOverlay(this.#db, workspaceId, rows, undefined);
            preparation.signal.throwIfAborted();
            for (const [alias, { origin, definition }] of enabled) {
                const resolution = resolutionOf(definition, overlay);
                outcomes.set(alias, { state: "active", detail: resolution });
                documents.push(membersDocument(definition, resolution, origin ?? (definition.provenance?.kind === "host-configuration" ? "host" : "workspace")));
            }
        }
        return {
            documents,
            outcomes,
            snapshot: { workspaceId, rows },
            publish: () => undefined,
            commit: async () => { await this.#apply(workspaceId, rows, preparation.signal); },
            abort: async () => {},
        };
    }

    async teardown(): Promise<void> {
        // Desired state is durable; the overlay keeps reflecting it after the workspace cools.
    }

    #projection(enabled: FunctionalityPreparation<MembersDefinition>["enabled"], root: string | null): OverlayRow[] {
        const rows = new Map<string, OverlayRow>();
        const admit = (definition: MembersDefinition): void => {
            const row = rowOf(definition, root);
            const key = `${row.effect}\0${row.glob}`;
            const current = rows.get(key);
            if (current === undefined || (current.source === "model" && row.source === "members")) rows.set(key, row);
        };
        for (const { definition } of enabled.values()) admit(definition);
        return [...rows.values()];
    }

    async #apply(workspaceId: number, rows: readonly OverlayRow[], signal?: AbortSignal): Promise<void> {
        const [createRows, stateRow, root] = await Promise.all([
            this.#db.crud_list_create_workspace_constraints.all<{ glob: string }>({ workspace_id: workspaceId }),
            this.#db.workspace_module_state_get.get<{ state: string }>({
                workspace_id: workspaceId,
                namespace_owner: MEMBERS_OWNER,
            }),
            GitMembership.workspaceRoot(this.#db, workspaceId),
        ]);
        if (createRows.length > 0) {
            let persistedKeys = new Set<string>();
            if (stateRow !== undefined) {
                try {
                    const parsed: unknown = JSON.parse(stateRow.state);
                    if (isRecord(parsed) && isRecord(parsed.definitions)) {
                        persistedKeys = new Set(Object.keys(parsed.definitions));
                    }
                } catch {
                    // ignore malformed state
                }
            }
            const activeSubtreePrefixes = rows
                .filter((row) => row.effect === "include")
                .map((row) => subtreePrefixOfGlob(row.glob, root))
                .filter((prefix): prefix is string => prefix !== null);
            const retiredCreates = createRows
                .map(({ glob }) => glob)
                .filter(
                    (glob) =>
                        persistedKeys.has(glob)
                        || persistedKeys.has(PathGlob.escape(glob))
                        || activeSubtreePrefixes.some((prefix) => isAliasInSubtree(glob, prefix, root)),
                );
            if (retiredCreates.length > 0) {
                await this.#db.crud_delete_create_workspace_constraints.run({
                    workspace_id: workspaceId,
                    globs: JSON.stringify(retiredCreates),
                });
            }
        }
        await this.#db.crud_delete_family_workspace_constraints.run({ workspace_id: workspaceId });
        if (rows.length > 0) {
            await this.#db.crud_insert_family_workspace_constraints.run({
                workspace_id: workspaceId,
                rows: JSON.stringify(rows.map(({ effect, glob, source }) => ({ effect, glob, source }))),
            });
        }
        // One owner reconciles membership after a constraint change: the workspace warm, which
        // coalesces with any pass already in flight and rescans once more after it — a detached
        // pass that read the previous rows can no longer land its stale resolution last.
        await this.#engine().warmWorkspaceDerivations(workspaceId, signal);
    }
}
