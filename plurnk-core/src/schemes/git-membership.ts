// SPEC {§membership} D4 — git-ls-files workspace membership. {§membership}
//
// When a workspace's `project_root` is a git working tree and `git:**` is active,
// the git-tracked files (`git ls-files`) are workspace MEMBERS.
// This module resolves that membership and (when token accounting is
// available) materializes active members' model-readable representation into a body channel,
// so they appear in the entry catalog (FIND-served) and are READ-able.
//
// Decisions realized here:
//   D1 — workspace identity lives on the workspace (project_root).
//   D3 — disk co-location: members are channel-less markers until materialized;
//        disk stays the truth.
//   D4 — git present + `git:**` → ls-files membership. Git absent → no ambient fs-walk;
//        member definitions and creation records remain the membership substrate.
//        The overlay (workspace_constraints: include | exclude) composes here:
//        `(ls-files ∪ include) − exclude` ({§membership-auto-add}).
//   D5 — source verification is exhaustive; projection and indexing are
//        change-gated ({§file-snapshot-revision}).
//
// Git resolution uses native Git (subprocess + hermeticGitEnv,
// AbortSignal-respecting).

import { errnoCode, isRecord, PathSyntax } from "@plurnk/plurnk-contracts";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import { execFile, spawn } from "node:child_process";
import { declaredFilterProgram, gitOutputMaxBytes, hermeticGitEnv } from "../config/git-env.ts";
import { promisify } from "node:util";
import { readdir, stat } from "node:fs/promises";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import HostPaths from "../config/HostPaths.ts";
import PathGlob, {
    type IgnoreDecision,
    type IgnoreSource,
    type ParsedIgnoreFile,
} from "../sql/PathGlob.ts";
import type { Db } from "../sql/Db.ts";
import type { PlurnkSchemeContext } from "./scheme-types.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import Namespace from "../sql/namespace.ts";
import FileCreationPolicy from "../config/file-creation-policy.ts";
import MembershipMaterialization from "./MembershipMaterialization.ts";
import ProjectRootPolicy, { type ParsedProjectRootPolicy } from "../config/ProjectRootPolicy.ts";
import {
    effectiveMembersOverlayRows,
    gitInnerPattern,
    isGitRule,
} from "./members-rules.ts";

// {§file-snapshot-revision} — a disk divergence captured at pre-turn:
// the entry's content before the Git-membership refresh versus its materialized
// representation after. The runtime session retains it as source=file evidence.
export interface FsDivergence {
    pathname: string;
    entryId: number;
    channel: string;
    before: string;
    after: string;
}

type SourceProjectionDisposition = "projected" | "unavailable" | "input-limit";

export interface SourceProjectionMetadata {
    mimetype: string;
    identity: string;
    disposition: SourceProjectionDisposition;
    maximumBytes?: number;
    observedBytes?: number;
    // {§mimetype-binary-input} — the handler's structured facts (an image's dimensions).
    facts?: Readonly<Record<string, unknown>>;
}

export interface MemberSnapshot {
    id: number;
    synced_sig: string | null;
    attributes: string;
    mimetype: string | null;
}

interface MembershipResolution {
    // {§membership} (#568): the `filter.*` key that made automatic inspection refuse the repository.
    refusedFilter?: string;
    members: string[];
    removed: FsDivergence[];
}

// One overlay row ({§tools-resource-materialization}): members / model — a projected definition (human-authored
// / model-proposed, the latter never admitted past the repository's ignore rules); create — the
// exact record of a file Plurnk wrote ({§fs-write-surface}).
export type OverlayRow = {
    effect: "include" | "exclude";
    glob: string;
    source: "create" | "members" | "model";
};

// What an overlay resolves to on disk — a read for the members family ({§tools-resource-materialization}).
export type OverlayResolution = {
    root: string;
    tracked: ReadonlySet<string>;
    members: string[];
    excluded: string[];
    masked: string[];
    scans: ReadonlyMap<string, readonly string[]>;
    excludeGlobs: readonly string[];
};

export type FileCreationAdmission =
    | {
        ok: true;
        // {§membership}: a creation is never incorporated by Git — an exact creation
        // record, or a projected member definition that already covers the path; never `git add`.
        incorporation: "definition" | "creation";
    }
    | {
        ok: false;
        code: string;
        status: 403;
        detail: string;
        extensions: Readonly<Record<string, unknown>>;
    };

export type FileCreationIncorporation = {
    origin: "constraint";
    creationRecord: boolean;
};



export default class GitMembership {
    // Workspace creation starts a background warm while the first model turn
    // performs its own eager membership refresh. Both are legitimate callers,
    // but materialization is a delete-then-insert channel write: overlapping
    // passes can race on the same (entry_id, body). Coalesce overlapping calls for
    // the same workspace into one pass; different workspaces remain independent.
    static #indexPasses = new WeakMap<Db, Map<number, Promise<FsDivergence[]>>>();

    static #execFileP = promisify(execFile);

    // project_root for a workspace. NULL = headless (no membership). Read once per
    // resolution; the File scheme reads the same column for its own root.
    static async #loadWorkspaceRoot(db: Db, workspaceId: number): Promise<string | null> {
        const row = await db.envelope_get_workspace.get<{ project_root: string | null }>({ id: workspaceId });
        return row?.project_root ?? null;
    }

    // Tracked files of one repo, workspace-relative via `git ls-files --stage -z`. Gitlinks
    // are filtered: a submodule is a repository boundary, not a file member. Empty → [].
    static async #gitTrackedFiles(root: string, signal: AbortSignal | undefined): Promise<string[]> {
        // NUL-delimited so paths with spaces/newlines survive.
        const { stdout } = await GitMembership.#execFileP("git", ["ls-files", "--stage", "-z"], { cwd: root, signal, maxBuffer: gitOutputMaxBytes(), env: hermeticGitEnv(root) });
        const files: string[] = [];
        for (const entry of stdout.split("\0")) {
            if (entry.length === 0) continue;
            const tab = entry.indexOf("\t");
            if (tab === -1) continue;
            if (entry.slice(0, entry.indexOf(" ")) === "160000") continue;  // gitlink — a submodule boundary
            files.push(entry.slice(tab + 1));
        }
        return files;
    }

    // Resolve a directory to the containing Git repository, or null when absent.
    static async #repoToplevel(dir: string, signal: AbortSignal | undefined, trustedRoot?: string): Promise<string | null> {
        try {
            const trusted = trustedRoot !== undefined && trustedRoot !== dir ? [trustedRoot, dir] : dir;
            const { stdout } = await GitMembership.#execFileP("git", ["rev-parse", "--show-toplevel"], { cwd: dir, signal, env: hermeticGitEnv(trusted) });
            return stdout.trim();
        } catch (cause) {
            // {§membership} — a repository git refuses as another account's is not "no repository":
            // the daemon was pointed at it and cannot read it, which the operator must hear.
            const raw = isRecord(cause) ? cause.stderr : undefined;
            const stderr = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : "";
            if (/dubious ownership/u.test(stderr)) {
                throw new Error(`Git refuses the repository at '${dir}' as owned by another account; point the workspace at the repository root or own it. ${stderr.split("\n")[0]}`, { cause });
            }
            return null;  // not a git tree (or the dir is gone) — contributes nothing
        }
    }

    // {§operator-config-workspace-settings}: background membership scans fail closed on invalid confinement config.
    static #policyFailClosed(): ParsedProjectRootPolicy {
        try {
            return ProjectRootPolicy.parse();
        } catch (cause) {
            if (cause instanceof ConfigurationError) return { mode: "none", base: null };
            throw cause;
        }
    }

    static #isOutsidePattern(pattern: string): boolean {
        return pattern.startsWith("/") || pattern === ".." || pattern.startsWith("../") || pattern.includes("/../") || pattern.endsWith("/..");
    }

    // {§membership} (#568): the repository automatic inspection may run Git in. A supplied
    // repository declaring a `filter.<name>.clean|process` program is refused — treated as no
    // repository — because `git status` index refresh could run that program as the daemon.
    static async #automaticRepository(
        dir: string,
        signal: AbortSignal | undefined,
        trustedRoot?: string,
    ): Promise<{ repository: string | null; refusedFilter: string | null }> {
        const policy = GitMembership.#policyFailClosed();
        if (policy.mode === "none") return { repository: null, refusedFilter: null };
        const repository = await GitMembership.#repoToplevel(dir, signal, trustedRoot);
        if (repository === null) return { repository: null, refusedFilter: null };
        if (policy.mode === "confined") {
            const jail = trustedRoot ?? dir;
            if (
                !(await ProjectRootPolicy.isWithinDirectory(policy.base, repository))
                || !(await ProjectRootPolicy.isWithinDirectory(jail, repository))
            ) {
                return { repository: null, refusedFilter: null };
            }
        }
        const refusedFilter = await declaredFilterProgram(repository, signal);
        return refusedFilter === null ? { repository, refusedFilter: null } : { repository: null, refusedFilter };
    }

    // A workspace owns exactly the repository containing project_root. Packages and
    // projects inside that repository share its Git state; unrelated repositories
    // belong to unrelated workspaces.
    static async projectRepository(db: Db, workspaceId: number, signal?: AbortSignal): Promise<string | null> {
        const root = await GitMembership.#loadWorkspaceRoot(db, workspaceId);
        if (root === null) return null;
        if (await WorkspaceConfig.readEffectiveKey(db, workspaceId, "PLURNK_SERVICE_GIT_ALLOWED") !== "1") return null;
        const policy = GitMembership.#policyFailClosed();
        if (policy.mode === "none") return null;
        if (policy.mode === "confined" && !(await ProjectRootPolicy.isWithinDirectory(policy.base, root))) return null;
        const repo = await GitMembership.#repoToplevel(root, signal);
        if (repo === null) return null;
        if (policy.mode === "confined" && !(await ProjectRootPolicy.isWithinDirectory(root, repo))) return null;
        return repo;
    }

    static async #activeAutomaticRepository(
        db: Db,
        workspaceId: number,
        root: string,
        signal?: AbortSignal,
        trustedRoot?: string,
    ): Promise<string | null> {
        const wsEnv = await WorkspaceConfig.resolve(db, workspaceId);
        if (wsEnv.PLURNK_SERVICE_GIT_ALLOWED !== "1") return null;
        return (await GitMembership.#automaticRepository(root, signal, trustedRoot)).repository;
    }

    // {§membership} (#1400): resolve the deepest existing ancestor directory for `key` so paths inside
    // a submodule, nested repository, or outside-root sibling repository resolve against that repository.
    static async #governingDirectory(root: string, key: string): Promise<string> {
        let current = dirname(resolve(root, key));
        while (current !== root) {
            try {
                if ((await stat(current)).isDirectory()) return current;
            } catch {
                // walk up toward root or nearest existing ancestor
            }
            const parent = dirname(current);
            if (parent === current) break;
            current = parent;
        }
        return current;
    }

    static async #governingRepository(
        db: Db,
        workspaceId: number,
        root: string,
        key: string,
        signal?: AbortSignal,
    ): Promise<string | null> {
        const dir = await GitMembership.#governingDirectory(root, key);
        return GitMembership.#activeAutomaticRepository(db, workspaceId, dir, signal, root);
    }

    // Parse `git check-ignore -v -z` NUL-delimited quadruples (`source\0line\0pattern\0path\0`).
    static async #checkIgnoreVerboseMap(
        repository: string,
        paths: readonly string[],
        signal: AbortSignal | undefined,
    ): Promise<Map<string, { readonly file: string; readonly line: number; readonly pattern: string }>> {
        const map = new Map<string, { readonly file: string; readonly line: number; readonly pattern: string }>();
        if (paths.length === 0) return map;
        const raw = await GitMembership.#checkIgnore(repository, paths, true, signal);
        if (raw.length === 0) return map;
        const hostPaths = new HostPaths();
        const tokens = raw.split("\0");
        for (let i = 0; i + 3 < tokens.length; i += 4) {
            const source = tokens[i] ?? "";
            const line = tokens[i + 1] ?? "";
            const pattern = tokens[i + 2] ?? "";
            const matchedPath = tokens[i + 3] ?? "";
            if (source.length === 0 || matchedPath.length === 0) continue;
            const file = isAbsolute(source) ? hostPaths.abbreviateUserPath(source) : source;
            map.set(matchedPath, { file, line: Number(line), pattern });
        }
        return map;
    }

    // {§membership} (#1866): Unified hierarchical `.ignore` > `.gitignore` evaluation across one `(root, repository)`
    // boundary (`repository === null` for non-Git workspaces). When no `.ignore` files exist along the queried
    // paths' ancestors, this reduces to a single `git check-ignore` call (or a pure no-op on non-Git roots).
    static async #evaluateWorkspaceIgnoreBatch(
        root: string,
        repository: string | null,
        items: ReadonlyArray<{ readonly key: string; readonly isDir: boolean }>,
        signal: AbortSignal | undefined,
        dotIgnoreCache = new Map<string, Promise<ParsedIgnoreFile | null>>(),
        gitFallbackCache = new Map<string, Promise<ParsedIgnoreFile | null>>(),
    ): Promise<{
        readonly decisions: Map<string, IgnoreDecision | null>;
        readonly hasDotIgnore: boolean;
    }> {
        const decisions = new Map<string, IgnoreDecision | null>();
        if (items.length === 0) return { decisions, hasDotIgnore: false };
        const baseDir = repository ?? root;
        const mapped: Array<{ readonly key: string; readonly baseRel: string; readonly isDir: boolean }> = [];
        for (const item of items) {
            const target = resolve(root, item.key);
            const baseRel = relative(baseDir, target).replaceAll("\\", "/");
            if (baseRel === "" || baseRel.startsWith("..") || isAbsolute(baseRel)) {
                decisions.set(item.key, null);
                continue;
            }
            mapped.push({ key: item.key, baseRel, isDir: item.isDir });
        }
        if (mapped.length === 0) return { decisions, hasDotIgnore: false };

        const ignoreFiles = await PathGlob.loadIgnoreAncestors(
            baseDir,
            mapped.map((m) => m.baseRel),
            dotIgnoreCache,
            ".ignore",
        );
        const hasDotIgnore = ignoreFiles.size > 0;

        if (repository === null) {
            if (!hasDotIgnore) {
                for (const m of mapped) decisions.set(m.key, null);
                return { decisions, hasDotIgnore: false };
            }
            for (const m of mapped) {
                decisions.set(m.key, PathGlob.evaluateIgnoreSync(m.baseRel, m.isDir, ignoreFiles));
            }
            return { decisions, hasDotIgnore: true };
        }

        if (!hasDotIgnore) {
            const probes = mapped.map((m) => (m.isDir ? `${m.baseRel}/` : m.baseRel));
            const hits = await GitMembership.#checkIgnoreVerboseMap(repository, [...new Set(probes)], signal);
            for (const m of mapped) {
                const probe = m.isDir ? `${m.baseRel}/` : m.baseRel;
                const hit = hits.get(probe);
                if (hit === undefined || hit.pattern.startsWith("!")) {
                    decisions.set(m.key, null);
                } else if (m.isDir && (hit.pattern.endsWith("/*") || hit.pattern.endsWith("/**"))) {
                    decisions.set(m.key, null);
                } else {
                    decisions.set(m.key, { ignored: true, source: { file: hit.file, line: hit.line } });
                }
            }
            return { decisions, hasDotIgnore: false };
        }

        // At least one `.ignore` file governs these paths in a Git workspace: query Git in one batch
        // for every ancestor directory and target undecided by `.ignore`.
        const gitProbes = new Set<string>();
        for (const m of mapped) {
            let idx = m.baseRel.indexOf("/");
            while (idx !== -1) {
                const ancDir = m.baseRel.slice(0, idx);
                if (PathGlob.matchTargetIgnore(ancDir, true, ignoreFiles) === null) {
                    gitProbes.add(`${ancDir}/`);
                }
                idx = m.baseRel.indexOf("/", idx + 1);
            }
            if (PathGlob.matchTargetIgnore(m.baseRel, m.isDir, ignoreFiles) === null) {
                gitProbes.add(m.isDir ? `${m.baseRel}/` : m.baseRel);
            }
        }
        const gitHits = await GitMembership.#checkIgnoreVerboseMap(repository, [...gitProbes], signal);
        const gitDirPruned = (dirRel: string): IgnoreSource | null => {
            const hit = gitHits.get(`${dirRel}/`);
            if (
                hit === undefined ||
                hit.pattern.startsWith("!") ||
                hit.pattern.endsWith("/*") ||
                hit.pattern.endsWith("/**")
            ) {
                return null;
            }
            return { file: hit.file, line: hit.line };
        };

        for (const m of mapped) {
            const unignoredAncs = new Set<string>();
            let pruned: IgnoreDecision | null = null;
            let idx = m.baseRel.indexOf("/");
            while (idx !== -1) {
                const ancDir = m.baseRel.slice(0, idx);
                const dotAnc = PathGlob.matchTargetIgnore(ancDir, true, ignoreFiles);
                if (dotAnc !== null) {
                    if (dotAnc.ignored) {
                        pruned = dotAnc;
                        break;
                    }
                    unignoredAncs.add(ancDir);
                } else {
                    const gitPruned = gitDirPruned(ancDir);
                    if (gitPruned !== null) {
                        pruned = { ignored: true, source: gitPruned };
                        break;
                    }
                }
                idx = m.baseRel.indexOf("/", idx + 1);
            }
            if (pruned !== null) {
                decisions.set(m.key, pruned);
                continue;
            }
            const dotTarget = PathGlob.matchTargetIgnore(m.baseRel, m.isDir, ignoreFiles);
            if (dotTarget !== null) {
                decisions.set(m.key, dotTarget);
                continue;
            }
            if (unignoredAncs.size === 0) {
                if (m.isDir) {
                    const dirHit = gitDirPruned(m.baseRel);
                    decisions.set(m.key, dirHit === null ? null : { ignored: true, source: dirHit });
                } else {
                    const hit = gitHits.get(m.baseRel);
                    decisions.set(
                        m.key,
                        hit !== undefined && !hit.pattern.startsWith("!")
                            ? { ignored: true, source: { file: hit.file, line: hit.line } }
                            : null,
                    );
                }
                continue;
            }
            const gitFallback = await PathGlob.loadGitIgnoreFallback(repository, [m.baseRel], gitFallbackCache);
            decisions.set(
                m.key,
                PathGlob.evaluateIgnoreSync(m.baseRel, m.isDir, gitFallback, "", unignoredAncs),
            );
        }
        return { decisions, hasDotIgnore: true };
    }

    static async #ignoreSourceForKey(
        root: string,
        repository: string | null,
        key: string,
        signal?: AbortSignal,
        isDir?: boolean,
        dotIgnoreCache?: Map<string, Promise<ParsedIgnoreFile | null>>,
        gitFallbackCache?: Map<string, Promise<ParsedIgnoreFile | null>>,
    ): Promise<IgnoreSource | null> {
        const resolvedIsDir =
            isDir ?? ((await stat(resolve(root, key)).catch(() => null))?.isDirectory() === true);
        const { decisions } = await GitMembership.#evaluateWorkspaceIgnoreBatch(
            root,
            repository,
            [{ key, isDir: resolvedIsDir }],
            signal,
            dotIgnoreCache,
            gitFallbackCache,
        );
        const decision = decisions.get(key) ?? null;
        return decision?.ignored === true ? decision.source : null;
    }

    // The exclusion (`!glob`) covering the path, if one does: it outranks every inclusion and every instruction standard.
    static async exclusionOf(db: Db, workspaceId: number, key: string): Promise<string | null> {
        const root = await GitMembership.#loadWorkspaceRoot(db, workspaceId);
        const rows = await effectiveMembersOverlayRows(db, workspaceId, root);
        return rows
            .filter((r) => r.effect === "exclude")
            .map((r) => r.glob)
            .toSorted()
            .find((glob) => PathGlob.matches(key, glob)) ?? null;
    }

    // {§membership} entry (3): a standards-backed instruction file (AGENTS.md) is
    // projected from disk, but the standard never outranks the operator's exclusions — a path the
    // active workspace ignore stack (`.ignore` / `.gitignore`) ignores, or an exclusion matches, contributes nothing.
    static async excludesInstruction(db: Db, workspaceId: number, key: string, signal?: AbortSignal): Promise<boolean> {
        if (await GitMembership.exclusionOf(db, workspaceId, key) !== null) return true;
        const root = await GitMembership.#loadWorkspaceRoot(db, workspaceId);
        if (root === null) return false;
        const repository = await GitMembership.#governingRepository(db, workspaceId, root, key, signal);
        return (await GitMembership.#ignoreSourceForKey(root, repository, key, signal, false)) !== null;
    }

    // {§fs-write-surface}: File consumes this decision; it does not repeat
    // scope, overlay, or Git policy at the write call site.
    static async planCreation(
        db: Db,
        workspaceId: number,
        key: string,
        signal?: AbortSignal,
    ): Promise<FileCreationAdmission> {
        const root = await GitMembership.#loadWorkspaceRoot(db, workspaceId);
        if (root === null) {
            throw new TypeError("File creation admission requires a workspace project root.");
        }
        const rootPolicy = ProjectRootPolicy.parse();
        const wsEnv = await WorkspaceConfig.resolve(db, workspaceId);
        const scope = ProjectRootPolicy.clampScope(FileCreationPolicy.serviceScope(wsEnv));
        const outsideRoot = key === ".." || key.startsWith("../");
        if (rootPolicy.mode === "confined") {
            if (!(await ProjectRootPolicy.isWithinDirectory(rootPolicy.base, root))) {
                return {
                    ok: false,
                    code: "project-root-confined",
                    status: 403,
                    detail: "The workspace project root is outside the operator-permitted directory.",
                    extensions: {
                        path: key,
                        retryable: false,
                    },
                };
            }
            if (outsideRoot || !(await ProjectRootPolicy.isWithinDirectory(root, resolve(root, key)))) {
                return {
                    ok: false,
                    code: "file-create-outside-scope",
                    status: 403,
                    detail: `Operator policy confines file creation to the workspace project root; '${key}' resolves outside it.`,
                    extensions: {
                        path: key,
                        scope,
                        retryable: false,
                    },
                };
            }
        }
        const effectiveRows = await effectiveMembersOverlayRows(db, workspaceId, root);
        const explicitMembersRules = effectiveRows.filter(
            (r) =>
                r.effect === "include"
                && r.source === "members"
                && r.glob !== "git:**"
                && r.glob !== "**/AGENTS.md"
                && r.glob !== "**/AGENTS.local.md",
        );
        const matchingPathRules = explicitMembersRules.filter((r) => !isGitRule(r.glob) && PathGlob.matches(key, r.glob));
        const matchingGitRules = explicitMembersRules.filter(
            (r) => isGitRule(r.glob) && PathGlob.matches(key, gitInnerPattern(r.glob), { dot: true }),
        );
        const includedByExplicitDefinition = matchingPathRules.length > 0 || matchingGitRules.length > 0;
        const isLocalAgentsPath = !outsideRoot && (key === "AGENTS.local.md" || key.endsWith("/AGENTS.local.md"));
        const coveredByAgentsLocalRule = isLocalAgentsPath
            && effectiveRows.some((r) => r.effect === "include" && r.glob === "**/AGENTS.local.md");
        if (!FileCreationPolicy.admits(scope, outsideRoot && !includedByExplicitDefinition)) {
            return {
                ok: false,
                code: scope === "none" ? "file-create-disabled" : "file-create-outside-scope",
                status: 403,
                detail: scope === "none"
                    ? `File creation is disabled for '${key}'.`
                    : `The effective creation scope '${scope}' does not admit '${key}'.`,
                extensions: {
                    path: key,
                    scope,
                    retryable: false,
                },
            };
        }

        const exclusion = await GitMembership.exclusionOf(db, workspaceId, key);
        if (exclusion !== null) {
            return {
                ok: false,
                code: "file-create-excluded",
                status: 403,
                detail: `A members exclusion (\`!${exclusion}\`) covers '${key}'.`,
                extensions: {
                    path: key,
                    glob: exclusion,
                    retryable: false,
                },
            };
        }

        const repository = await GitMembership.#governingRepository(db, workspaceId, root, key, signal);
        if (includedByExplicitDefinition) {
            // {§membership} (#1897): Scoped `git:<dir>/**` and repo-root `<dir>/**` resolve via `git ls-files`,
            // so a newly created untracked file needs a `creation` record to remain visible until tracked.
            const rootRepo = await GitMembership.#activeAutomaticRepository(db, workspaceId, root, signal);
            const pathRuleScansViaDisk = matchingPathRules.some((r) => {
                if (repository === null || (r.glob !== "**" && !r.glob.endsWith("/**"))) return true;
                const dirKey = r.glob === "**" ? "." : r.glob.slice(0, -3);
                if (PathSyntax.hasGlob(dirKey)) return true;
                const absDir = resolve(root, dirKey);
                const scansAsGitRepoRoot = absDir === repository && (r.glob === "**" || r.glob.startsWith("../") || repository !== rootRepo);
                return !scansAsGitRepoRoot;
            });
            return { ok: true, incorporation: pathRuleScansViaDisk ? "definition" : "creation" };
        }

        if (coveredByAgentsLocalRule) {
            const rootRepo = await GitMembership.#activeAutomaticRepository(db, workspaceId, root, signal);
            const inSameBoundary = repository === rootRepo && !key.split("/").some((seg) => seg === "node_modules" || seg.startsWith("."));
            return { ok: true, incorporation: inSameBoundary ? "definition" : "creation" };
        }
        const ignoredSource = await GitMembership.#ignoreSourceForKey(root, repository, key, signal, false);
        if (ignoredSource !== null) {
            const fromDotIgnore =
                ignoredSource.file === ".ignore" || ignoredSource.file.endsWith("/.ignore");
            return {
                ok: false,
                code: "file-create-gitignored",
                status: 403,
                detail: fromDotIgnore
                    ? `Active .ignore policy (${ignoredSource.file}:${ignoredSource.line}) ignores '${key}', and no members definition includes it.`
                    : `Active Git policy ignores '${key}', and no members definition includes it.`,
                extensions: {
                    path: key,
                    recovery: `mcp({ server: "plurnk", tool: "members", aside: "...", arguments: { path: ${JSON.stringify(key)} } })`,
                    retryable: false,
                },
            };
        }
        // {§membership}: not ignored, in root, admitted — still a record, never a stage.
        return { ok: true, incorporation: "creation" };
    }

    // {§fs-write-surface}: this is the only incorporation owner. The caller has already
    // created and materialized the entry; the record row is the transaction's final fallible state
    // change. {§membership}: Plurnk never runs `git add` — a created file is a member
    // because a record says so, exactly like every other added file in the model's universe.
    static async incorporateCreation(
        db: Db,
        workspaceId: number,
        entryId: number,
        key: string,
        admission: Extract<FileCreationAdmission, { ok: true }>,
    ): Promise<FileCreationIncorporation> {
        await db.crud_set_origin.run({ entry_id: entryId, membership_origin: "constraint" });
        if (admission.incorporation === "definition") return { origin: "constraint", creationRecord: false };
        await db.crud_insert_generated_workspace_constraint.run({ workspace_id: workspaceId, glob: key });
        return { origin: "constraint", creationRecord: true };
    }

    static removeCreationRecord(db: Db, workspaceId: number, key: string): Promise<unknown> {
        return db.crud_delete_generated_workspace_constraint.run({ workspace_id: workspaceId, glob: key });
    }

    // {§membership}: the repository contributes its TRACKED files filtered by hierarchical `.ignore`
    // rules (#1866); explicit `PLURNK_MEMBERS_*` definitions remain higher-precedence grantors.
    static async #projectMembers(root: string, repoRoot: string, signal: AbortSignal | undefined): Promise<string[]> {
        const policy = GitMembership.#policyFailClosed();
        if (policy.mode === "none") return [];
        const trackedFiles = await GitMembership.#gitTrackedFiles(repoRoot, signal);
        const ignoreFiles = await PathGlob.loadIgnoreAncestors(repoRoot, trackedFiles);
        const members = new Set<string>();
        for (const file of trackedFiles) {
            if (
                ignoreFiles.size > 0 &&
                PathGlob.evaluateIgnoreSync(file, false, ignoreFiles)?.ignored === true
            ) {
                continue;
            }
            const key = Namespace.fromRepositoryPath(file, root, repoRoot);
            if (policy.mode === "confined") {
                if (GitMembership.#isOutsidePattern(key)) continue;
                if (!(await ProjectRootPolicy.isWithinDirectory(root, resolve(root, key)))) continue;
            }
            members.add(key);
        }
        return [...members];
    }

    static #isExcluded(
        pathname: string,
        excludeGlobs: readonly string[],
        exactIncluded: ReadonlySet<string>,
    ): boolean {
        if (excludeGlobs.length === 0) return false;
        for (const glob of excludeGlobs) {
            if (!PathSyntax.hasGlob(glob)) {
                if (PathGlob.matches(pathname, glob)) return true;
            } else if (!exactIncluded.has(pathname) && PathGlob.matches(pathname, glob)) {
                return true;
            }
        }
        return false;
    }

    // Single-sources the (git ∪ include) derivation and the exclusion globs for
    // #reconcileGitMembership (compose + reconcile) and resolveOverlay (a read for the members
    // family, {§tools-resource-materialization}). Headless → null.
    static async #resolveOverlayInputs(
        db: Db,
        workspaceId: number,
        signal: AbortSignal | undefined,
        constraints: readonly OverlayRow[],
    ): Promise<{ root: string; gitMembers: string[]; included: string[]; exactIncluded: ReadonlySet<string>; masked: string[]; excludeGlobs: string[]; scans: Map<string, string[]>; refusedFilter: string | null } | null> {
        const root = await GitMembership.#loadWorkspaceRoot(db, workspaceId);
        if (root === null) return null;   // headless — no disk surface to resolve
        const policy = GitMembership.#policyFailClosed();
        if (policy.mode === "none") return null;
        if (policy.mode === "confined" && !(await ProjectRootPolicy.isWithinDirectory(policy.base, root))) return null;

        const excludeGlobs = constraints.filter((c) => c.effect === "exclude").map((c) => c.glob);
        const definitionGlobs = [...new Set(constraints.filter((c) => c.effect === "include" && c.source === "members").map((c) => c.glob))];
        const creationKeys = constraints.filter((c) => c.effect === "include" && c.source === "create").map((c) => c.glob);
        // A human definition of the same pattern already admits it, past ignore; scan it once.
        const modelGlobs = [...new Set(constraints.filter((c) => c.effect === "include" && c.source === "model").map((c) => c.glob))]
            .filter((pattern) => !definitionGlobs.includes(pattern));

        // {§membership} {§operator-config-workspace-settings}: PLURNK_SERVICE_GIT_ALLOWED=0 narrows
        // most-restrictive-wins across host -> service -> workspace; `git:**` is a first-class members rule.
        const wsEnv = await WorkspaceConfig.resolve(db, workspaceId);
        const gitAllowed = wsEnv.PLURNK_SERVICE_GIT_ALLOWED === "1";
        const hasRootGitRule = definitionGlobs.includes("git:**") || modelGlobs.includes("git:**");
        let gitMembers: string[] = [];
        let repository: string | null = null;
        let refusedFilter: string | null = null;
        if (gitAllowed) {
            const autoRepo = await GitMembership.#automaticRepository(root, signal);
            repository = autoRepo.repository;
            if (hasRootGitRule) {
                refusedFilter = autoRepo.refusedFilter;
                if (repository !== null) {
                    gitMembers = await GitMembership.#projectMembers(root, repository, signal);
                }
            }
        }

        const isUnrootedHome = repository === null && resolve(root) === new HostPaths().home;
        const repos = new Map<string, Promise<string | null>>([[root, Promise.resolve(repository)]]);
        const governingRepo = async (pathname: string): Promise<string | null> => {
            if (!gitAllowed) return null;
            const dir = await GitMembership.#governingDirectory(root, pathname);
            let cached = repos.get(dir);
            if (cached === undefined) {
                cached = GitMembership.#automaticRepository(dir, signal, repository ?? root).then((r) => r.repository);
                repos.set(dir, cached);
            }
            return cached;
        };
        const dotIgnoreCaches = new Map<string, Map<string, Promise<ParsedIgnoreFile | null>>>();
        const gitFallbackCaches = new Map<string, Map<string, Promise<ParsedIgnoreFile | null>>>();
        const cacheFor = (
            map: Map<string, Map<string, Promise<ParsedIgnoreFile | null>>>,
            base: string,
        ): Map<string, Promise<ParsedIgnoreFile | null>> => {
            let entry = map.get(base);
            if (entry === undefined) {
                entry = new Map();
                map.set(base, entry);
            }
            return entry;
        };
        const ignoredBy = async (pathname: string, isDir = false): Promise<boolean> => {
            const targetRepo = await governingRepo(pathname);
            const base = targetRepo ?? root;
            const source = await GitMembership.#ignoreSourceForKey(
                root,
                targetRepo,
                pathname,
                signal,
                isDir,
                cacheFor(dotIgnoreCaches, base),
                cacheFor(gitFallbackCaches, base),
            );
            return source !== null;
        };

        const scans = new Map<string, string[]>();
        const exactIncluded = new Set<string>();
        const defined: string[] = [];
        const admitted: string[] = [];
        const masked: string[] = [];

        for (const pattern of definitionGlobs) {
            if (pattern === "git:**") {
                scans.set(pattern, gitMembers);
                continue;
            }
            if (pattern === "**/AGENTS.md" || pattern === "**/AGENTS.local.md") {
                const targetName = pattern === "**/AGENTS.local.md" ? "AGENTS.local.md" : "AGENTS.md";
                const rawMatches = await GitMembership.#scanInstructionPattern(root, targetName, signal, isUnrootedHome);
                scans.set(pattern, rawMatches);
                if (pattern === "**/AGENTS.local.md") {
                    defined.push(...rawMatches);
                } else {
                    for (const pathname of rawMatches) {
                        if (await ignoredBy(pathname)) masked.push(pathname);
                        else defined.push(pathname);
                    }
                }
                continue;
            }
            const scan = await GitMembership.#scanIncluded(root, [pattern], signal, gitAllowed, repository, isUnrootedHome);
            scans.set(pattern, scan);
            defined.push(...scan);
            if (!isGitRule(pattern) && !PathSyntax.hasGlob(pattern)) {
                for (const pathname of scan) exactIncluded.add(pathname);
            }
        }

        for (const pathname of await GitMembership.#scanCreations(root, creationKeys, signal)) {
            if (await ignoredBy(pathname)) masked.push(pathname);
            else {
                admitted.push(pathname);
                exactIncluded.add(pathname);
            }
        }
        // {§tools-resource-materialization} {§membership}: exact file inclusions and patterns explicitly targeting
        // an ignored directory bypass `.ignore`/`.gitignore`; broad wildcard model globs respect working-set curation.
        for (const pattern of modelGlobs) {
            if (pattern === "git:**") {
                scans.set(pattern, gitMembers);
                continue;
            }
            if (pattern === "**/AGENTS.md" || pattern === "**/AGENTS.local.md") {
                const targetName = pattern === "**/AGENTS.local.md" ? "AGENTS.local.md" : "AGENTS.md";
                const rawMatches = await GitMembership.#scanInstructionPattern(root, targetName, signal, isUnrootedHome);
                scans.set(pattern, rawMatches);
                if (pattern === "**/AGENTS.local.md") {
                    admitted.push(...rawMatches);
                } else {
                    for (const pathname of rawMatches) {
                        if (await ignoredBy(pathname)) masked.push(pathname);
                        else admitted.push(pathname);
                    }
                }
                continue;
            }
            const staticPrefix = ProjectRootPolicy.staticPrefixOfGlob(pattern);
            const explicitTarget = !PathSyntax.hasGlob(pattern)
                || (staticPrefix.length > 0 && await ignoredBy(staticPrefix, true));
            const scan = await GitMembership.#scanIncluded(
                root,
                [pattern],
                signal,
                gitAllowed,
                repository,
                isUnrootedHome,
            );
            scans.set(pattern, scan);
            if (isGitRule(pattern)) {
                admitted.push(...scan);
                continue;
            }
            for (const pathname of scan) {
                if (!explicitTarget && await ignoredBy(pathname)) masked.push(pathname);
                else {
                    admitted.push(pathname);
                    if (!PathSyntax.hasGlob(pattern)) exactIncluded.add(pathname);
                }
            }
        }
        const included = [...new Set([...defined, ...admitted])]; // {§membership-auto-add}
        const includedSet = new Set(included);
        const unincludedMasked = [...new Set(masked)].filter((pathname) => !includedSet.has(pathname));
        return { root, gitMembers, included, exactIncluded, masked: unincludedMasked, excludeGlobs, scans, refusedFilter };
    }

    static async #scanInstructionPattern(
        root: string,
        targetName: "AGENTS.md" | "AGENTS.local.md",
        signal: AbortSignal | undefined,
        rootOnly = false,
    ): Promise<string[]> {
        const out: string[] = [];
        const walk = async (relativeDir: string): Promise<void> => {
            if (signal?.aborted) return;
            const entries = await readdir(join(root, relativeDir), { withFileTypes: true }).catch(() => []);
            if (relativeDir.length > 0 && entries.some((entry) => entry.name === ".git")) return;
            for (const entry of entries) {
                if (signal?.aborted) return;
                const childRelative = relativeDir.length === 0 ? entry.name : `${relativeDir}/${entry.name}`;
                if (entry.isDirectory()) {
                    if (rootOnly || entry.name.startsWith(".") || entry.name === "node_modules") continue;
                    await walk(childRelative);
                } else if (entry.isFile() && entry.name === targetName) {
                    out.push(childRelative);
                }
            }
        };
        await walk("");
        return out.toSorted();
    }

    static async #removeMissingCreationRecords(
        db: Db,
        workspaceId: number,
        root: string,
    ): Promise<void> {
        const constraints = await db.crud_list_workspace_constraints.all<OverlayRow>({ workspace_id: workspaceId });
        for (const { effect, glob: key, source } of constraints) {
            if (effect !== "include" || source !== "create") continue;
            try {
                if ((await stat(resolve(root, key))).isFile()) continue;
            } catch (cause) {
                if (errnoCode(cause) !== "ENOENT") throw cause;
            }
            await GitMembership.removeCreationRecord(db, workspaceId, key);
        }
    }

    // Resolve a workspace's file membership: the desired set is (git ls-files ∪ include
    // patterns) − exclude patterns (SPEC {§membership} overlay), reconciled against the registered
    // overlay-owned members so entries == members. Channel-less rows — disk is the
    // truth (D3); the row is the membership marker File.read gates on. Returns the
    // desired pathnames so the caller can materialize them through writeEntry.
    //
    // signal-respecting: git shell-outs + the pattern scans honor `signal`. Headless
    // (no project_root) yields nothing; a non-git root with inclusions still resolves.
    static async #reconcileGitMembership(
        db: Db,
        workspaceId: number,
        signal: AbortSignal | undefined,
    ): Promise<MembershipResolution> {
        const root = await GitMembership.#loadWorkspaceRoot(db, workspaceId);
        if (root === null) return { members: [], removed: [] };
        await GitMembership.#removeMissingCreationRecords(db, workspaceId, root);
        const stored = await db.crud_list_workspace_constraints.all<OverlayRow>({ workspace_id: workspaceId });
        const constraints = await effectiveMembersOverlayRows(db, workspaceId, root, stored);
        const inputs = await GitMembership.#resolveOverlayInputs(db, workspaceId, signal, constraints);
        if (inputs === null) return { members: [], removed: [] };   // headless — no disk surface to resolve
        const { gitMembers: members, included, exactIncluded, masked, excludeGlobs, refusedFilter } = inputs;

        // Compose: (git ∪ include) − exclude ({§membership-auto-add}). An inclusion wins
        // provenance when both grantors admit a path; outside-root write authority
        // must not collapse into a read-only Git origin.
        const includedSet = new Set(included);
        const passesExclusions = (p: string): boolean => !GitMembership.#isExcluded(p, excludeGlobs, exactIncluded);
        const desiredGit = members.filter((p) => !includedSet.has(p) && passesExclusions(p));
        const desiredIncluded = included.filter(passesExclusions);
        const desired = [...desiredGit, ...desiredIncluded]; // bare canon keys ({§fs-namespace}) — ls-files output IS the canon
        const candidateSet = new Set([...members, ...included, ...masked]);

        // Reconcile so entries == members (the constitutive invariant): register the
        // desired with their origin, then un-register any overlay-owned member ('git'
        // or 'constraint') no longer desired — untracked, unmatched, or newly excluded.
        // {§membership-auto-add} — two set statements: the desired land with their origin;
        // every overlay-owned member outside the desired set leaves, its prior body riding out.
        if (desired.length > 0) {
            await db.crud_register_workspace_members.run({
                workspace_id: workspaceId,
                members: JSON.stringify([
                    ...desiredGit.map((pathname) => ({ pathname, origin: "git" })),
                    ...desiredIncluded.map((pathname) => ({ pathname, origin: "constraint" })),
                ]),
            });
        }
        const gone = await db.crud_unregister_stale_members.all<{ id: number; pathname: string; prior: string | null }>({
            workspace_id: workspaceId,
            desired: JSON.stringify(desired),
        });
        // A path that left Git/include membership also left disk truth (for example an untracked
        // deletion or staged rename). An exclusion is policy, not a filesystem occurrence, and is
        // therefore silent.
        const removed = gone.flatMap(({ id, pathname, prior }): FsDivergence[] => prior !== null && !candidateSet.has(pathname)
            ? [{ pathname, entryId: id, channel: "body", before: prior, after: "" }]
            : []);
        return { members: desired, removed, ...(refusedFilter === null ? {} : { refusedFilter }) };
    }

    static workspaceRoot(db: Db, workspaceId: number): Promise<string | null> {
        return GitMembership.#loadWorkspaceRoot(db, workspaceId);
    }

    // {§membership-auto-add} — the model's universe beyond membership: untracked, non-ignored files on
    // broad directory scans, plus all regular files inside explicitly targeted gitignored or outside-root
    // directories and exact file targets, subject to exclusions and project-root confinement.
    static async ambientCandidates(db: Db, workspaceId: number, prefix: string | null, signal: AbortSignal | undefined): Promise<string[]> {
        const root = await GitMembership.#loadWorkspaceRoot(db, workspaceId);
        if (root === null) return [];
        const policy = GitMembership.#policyFailClosed();
        if (policy.mode === "none") return [];
        if (policy.mode === "confined" && !(await ProjectRootPolicy.isWithinDirectory(policy.base, root))) return [];
        const literal = prefix === null || prefix === "" ? "" : prefix;
        if (literal === "..") return [];
        if (literal.startsWith("../") && policy.mode === "confined") return [];
        const directory = literal.includes("/") ? literal.slice(0, literal.lastIndexOf("/")) : "";
        const climbsWithoutTargetDir =
            directory === ".."
            || /^(?:\.\.\/)+\.\.$/u.test(directory)
            || (literal.startsWith("../") && literal.replace(/^(?:\.\.\/)+/u, "") === "");
        if (climbsWithoutTargetDir) {
            return literal !== "" && !literal.endsWith("/") && await GitMembership.isAmbientCandidate(db, workspaceId, literal, signal)
                ? [literal]
                : [];
        }
        const constraints = await effectiveMembersOverlayRows(db, workspaceId, root);
        const excludeGlobs = constraints.filter((c) => c.effect === "exclude").map((c) => c.glob);
        const hasRootGitRule = constraints.some((c) => c.effect === "include" && c.glob === "git:**");
        const repository = await GitMembership.#activeAutomaticRepository(db, workspaceId, root, signal);
        const absDirectory = directory === "" ? root : resolve(root, directory);
        if (policy.mode === "confined" && !(await ProjectRootPolicy.isWithinDirectory(root, absDirectory))) return [];
        let files: string[] = [];
        if (directory === "" || (await stat(absDirectory).catch(() => null))?.isDirectory() === true) {
            const dirRepository = directory === ""
                ? repository
                : await GitMembership.#activeAutomaticRepository(db, workspaceId, absDirectory, signal, repository ?? root);
            const directoryIgnored = directory !== ""
                ? (await GitMembership.#ignoreSourceForKey(root, dirRepository, directory, signal, true)) !== null
                : false;
            if (directoryIgnored || dirRepository === null) {
                files = await GitMembership.#scanIncluded(
                    root,
                    [directory === "" ? "**" : `${directory}/**`],
                    signal,
                    false,
                    null,
                    false,
                    !directoryIgnored,
                );
            } else if (dirRepository !== repository || !hasRootGitRule) {
                const subDir = relative(dirRepository, absDirectory).replaceAll("\\", "/");
                const tracked = (await GitMembership.#projectMembers(root, dirRepository, signal))
                    .filter((file) => subDir === "" || file.startsWith(`${directory}/`));
                const untracked = (await GitMembership.#gitUntrackedFiles(dirRepository, subDir, signal))
                    .map((file) => Namespace.fromRepositoryPath(file, root, dirRepository));
                files = await GitMembership.#applyGitDotIgnoreOverrides(
                    root,
                    dirRepository,
                    absDirectory,
                    [...new Set([...tracked, ...untracked])],
                    signal,
                );
            } else {
                const untracked = await GitMembership.#gitUntrackedFiles(root, directory, signal);
                files = await GitMembership.#applyGitDotIgnoreOverrides(
                    root,
                    dirRepository,
                    absDirectory,
                    untracked,
                    signal,
                );
            }
        }
        const filtered = files
            .filter((pathname) => pathname.startsWith(literal) && !excludeGlobs.some((glob) => PathGlob.matches(pathname, glob)));
        if (
            literal !== ""
            && !literal.endsWith("/")
            && !filtered.includes(literal)
            && await GitMembership.isAmbientCandidate(db, workspaceId, literal, signal)
        ) {
            filtered.push(literal);
        }
        if (policy.mode !== "confined") return filtered.toSorted();
        const confined: string[] = [];
        for (const pathname of filtered) {
            if (GitMembership.#isOutsidePattern(pathname)) continue;
            if (await ProjectRootPolicy.isWithinDirectory(root, resolve(root, pathname))) {
                confined.push(pathname);
            }
        }
        return confined.toSorted();
    }

    // {§membership-auto-add} — whether one exact key is eligible for admission: an existing regular file
    // within confinement, not barred by an exact literal `!path` exclusion.
    static async isAmbientCandidate(db: Db, workspaceId: number, key: string, _signal?: AbortSignal): Promise<boolean> {
        if (key === "" || key === ".." || key.endsWith("/..") || isAbsolute(key)) return false;
        const root = await GitMembership.#loadWorkspaceRoot(db, workspaceId);
        if (root === null) return false;
        const policy = GitMembership.#policyFailClosed();
        if (policy.mode === "none") return false;
        if (policy.mode === "confined") {
            if (GitMembership.#isOutsidePattern(key)) return false;
            if (!(await ProjectRootPolicy.isWithinDirectory(policy.base, root))) return false;
            if (!(await ProjectRootPolicy.isWithinDirectory(root, resolve(root, key)))) return false;
        }
        try {
            if (!(await stat(resolve(root, key))).isFile()) return false;
        } catch {
            return false;
        }
        const constraints = await effectiveMembersOverlayRows(db, workspaceId, root);
        return !constraints.some((c) => c.effect === "exclude" && !PathSyntax.hasGlob(c.glob) && PathGlob.matches(key, c.glob));
    }

    // Untracked, unignored files under one directory of the root: `git ls-files --others
    // --exclude-standard`, cwd-relative like the tracked listing. A nested repository is a boundary
    // (listed as a directory) and is dropped.
    static async #gitUntrackedFiles(root: string, directory: string, signal: AbortSignal | undefined): Promise<string[]> {
        const { stdout } = await GitMembership.#execFileP("git", ["ls-files", "--others", "--exclude-standard", "-z", "--", directory === "" ? "." : directory],
            { cwd: root, signal, maxBuffer: gitOutputMaxBytes(), env: hermeticGitEnv(root) });
        return stdout.split("\0").filter((entry) => entry.length > 0 && !entry.endsWith("/"));
    }

    // {§membership} (#1866): Apply hierarchical `.ignore` exclusions and `!` re-inclusions over a Git
    // repository's candidate listing. When no `.ignore` file exists in reachable un-ignored directories,
    // returns `baseFiles` untouched with zero file-walk overhead.
    static async #applyGitDotIgnoreOverrides(
        root: string,
        repository: string,
        absDirectory: string,
        baseFiles: readonly string[],
        signal: AbortSignal | undefined,
    ): Promise<string[]> {
        const knownUnignoredDirs = new Set<string>([""]);
        for (const key of baseFiles) {
            const repoRel = relative(repository, resolve(root, key)).replaceAll("\\", "/");
            if (repoRel === "" || repoRel.startsWith("..") || isAbsolute(repoRel)) continue;
            let idx = repoRel.indexOf("/");
            while (idx !== -1) {
                knownUnignoredDirs.add(repoRel.slice(0, idx));
                idx = repoRel.indexOf("/", idx + 1);
            }
        }

        const discovery = await PathGlob.discoverIgnoreTree(repository, {
            scanDir: absDirectory,
            signal,
            stopAtNestedGit: true,
            isExternalDirPruned: async (relDirs) => {
                const unknown = relDirs.filter((dir) => !knownUnignoredDirs.has(dir));
                if (unknown.length === 0) return new Set<string>();
                const probes = unknown.map((dir) => `${dir}/`);
                const hits = await GitMembership.#checkIgnoreVerboseMap(repository, probes, signal);
                const pruned = new Set<string>();
                for (const dir of unknown) {
                    const hit = hits.get(`${dir}/`);
                    if (
                        hit !== undefined &&
                        !hit.pattern.startsWith("!") &&
                        !hit.pattern.endsWith("/*") &&
                        !hit.pattern.endsWith("/**")
                    ) {
                        pruned.add(dir);
                    }
                }
                return pruned;
            },
        });

        if (discovery.files.size === 0) return [...baseFiles];

        const relScanRaw = relative(repository, resolve(absDirectory)).replaceAll("\\", "/");
        const relScan = relScanRaw === "" || relScanRaw.startsWith("..") || isAbsolute(relScanRaw)
            ? ""
            : relScanRaw;

        const out = new Set<string>();
        for (const key of baseFiles) {
            const repoRel = relative(repository, resolve(root, key)).replaceAll("\\", "/");
            if (repoRel === "" || repoRel.startsWith("..") || isAbsolute(repoRel)) continue;
            if (PathGlob.evaluateIgnoreSync(repoRel, false, discovery.files, relScan)?.ignored === true) {
                continue;
            }
            out.add(key);
        }

        if (!discovery.hasNegation) return [...out];

        const gitFallbackCache = new Map<string, Promise<ParsedIgnoreFile | null>>();
        const hasUnignoredAncestor = (repoRel: string): Set<string> => {
            const matched = new Set<string>();
            let idx = repoRel.indexOf("/");
            while (idx !== -1) {
                const anc = repoRel.slice(0, idx);
                if (discovery.unignoredDirs.has(anc)) matched.add(anc);
                idx = repoRel.indexOf("/", idx + 1);
            }
            return matched;
        };

        const walkReachable = async (repoDir: string): Promise<void> => {
            if (signal?.aborted) return;
            const absDir = repoDir === "" ? repository : join(repository, repoDir);
            const entries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
            if (repoDir !== "" && entries.some((entry) => entry.name === ".git")) return;
            for (const entry of entries) {
                if (signal?.aborted) return;
                const childRepoRel = repoDir === "" ? entry.name : `${repoDir}/${entry.name}`;
                if (entry.isDirectory()) {
                    if (entry.name === ".git" || entry.name === "node_modules") continue;
                    if (discovery.reachableDirs.has(childRepoRel)) {
                        await walkReachable(childRepoRel);
                    }
                } else if (entry.isFile()) {
                    const key = Namespace.fromRepositoryPath(childRepoRel, root, repository);
                    if (out.has(key)) continue;
                    const decision = PathGlob.evaluateIgnoreSync(
                        childRepoRel,
                        false,
                        discovery.files,
                        relScan,
                    );
                    if (decision !== null) {
                        if (!decision.ignored) out.add(key);
                        continue;
                    }
                    const unignoredAncs = hasUnignoredAncestor(childRepoRel);
                    if (unignoredAncs.size > 0) {
                        const gitFallback = await PathGlob.loadGitIgnoreFallback(
                            repository,
                            [childRepoRel],
                            gitFallbackCache,
                        );
                        const gitDecision = PathGlob.evaluateIgnoreSync(
                            childRepoRel,
                            false,
                            gitFallback,
                            "",
                            unignoredAncs,
                        );
                        if (gitDecision?.ignored !== true) {
                            out.add(key);
                        }
                    }
                }
            }
        };

        await walkReachable(relScan);
        return [...out];
    }

    static async resolveGitMembership(
        db: Db,
        workspaceId: number,
        signal: AbortSignal | undefined,
    ): Promise<string[]> {
        return (await GitMembership.#reconcileGitMembership(db, workspaceId, signal)).members;
    }

    // {§tools-resource-materialization} — what an overlay resolves to, without mutating: the committed rows
    // when `rows` is undefined, else the engine's creation records plus the given family rows (a
    // family preparing its projection). Headless → null.
    static async resolveOverlay(
        db: Db,
        workspaceId: number,
        rows: readonly OverlayRow[] | undefined,
        signal: AbortSignal | undefined,
    ): Promise<OverlayResolution | null> {
        const workspaceRoot = await GitMembership.#loadWorkspaceRoot(db, workspaceId);
        const stored = await db.crud_list_workspace_constraints.all<OverlayRow>({ workspace_id: workspaceId });
        const constraints = rows === undefined
            ? await effectiveMembersOverlayRows(db, workspaceId, workspaceRoot, stored)
            : [...stored.filter((row) => row.source === "create"), ...rows];
        const inputs = await GitMembership.#resolveOverlayInputs(db, workspaceId, signal, constraints);
        if (inputs === null) return null;
        const { root, gitMembers, included, exactIncluded, masked, excludeGlobs, scans } = inputs;
        const excludedBy = (p: string): boolean => GitMembership.#isExcluded(p, excludeGlobs, exactIncluded);
        const candidates = [...new Set([...gitMembers, ...included])].toSorted();
        return {
            root,
            tracked: new Set(gitMembers),
            members: candidates.filter((p) => !excludedBy(p)),
            excluded: candidates.filter(excludedBy),
            masked,
            scans,
            excludeGlobs,
        };
    }

    // {§membership} The ignore rule that excludes `key` across `.ignore` > `.gitignore`: its file, shown
    // beneath the repository / workspace root or the home as `~/`, and its line; null when nothing ignores it.
    static async ignoreSource(db: Db, workspaceId: number, key: string, signal: AbortSignal | undefined): Promise<{ file: string; line: number } | null> {
        const root = await GitMembership.#loadWorkspaceRoot(db, workspaceId);
        if (root === null) return null;
        const policy = GitMembership.#policyFailClosed();
        if (policy.mode === "none") return null;
        if (policy.mode === "confined") {
            if (GitMembership.#isOutsidePattern(key)) return null;
            if (!(await ProjectRootPolicy.isWithinDirectory(root, resolve(root, key)))) return null;
        }
        const repository = await GitMembership.#governingRepository(db, workspaceId, root, key, signal);
        return GitMembership.#ignoreSourceForKey(root, repository, key, signal);
    }

    // Whether the active workspace ignore stack (`.ignore` > `.gitignore`) ignores `key`; null when
    // neither an automatic repository nor any `.ignore` file governs it.
    static async isIgnored(db: Db, workspaceId: number, key: string, signal: AbortSignal | undefined): Promise<boolean | null> {
        const root = await GitMembership.#loadWorkspaceRoot(db, workspaceId);
        if (root === null) return null;
        const policy = GitMembership.#policyFailClosed();
        if (policy.mode === "none") return null;
        if (policy.mode === "confined") {
            if (GitMembership.#isOutsidePattern(key)) return null;
            if (!(await ProjectRootPolicy.isWithinDirectory(root, resolve(root, key)))) return null;
        }
        const repository = await GitMembership.#governingRepository(db, workspaceId, root, key, signal);
        const resolvedIsDir = (await stat(resolve(root, key)).catch(() => null))?.isDirectory() === true;
        const { decisions, hasDotIgnore } = await GitMembership.#evaluateWorkspaceIgnoreBatch(
            root,
            repository,
            [{ key, isDir: resolvedIsDir }],
            signal,
        );
        if (repository === null && !hasDotIgnore) return null;
        if (!decisions.has(key)) return null;
        return decisions.get(key)?.ignored === true;
    }

    // The files one include pattern names on disk — the members family's preview of an `add`.
    // {§membership} (#1897) Determine whether `key` is tracked by a separate Git repository
    // (sibling or nested repo distinct from the workspace root repository).
    static async externalTrackedRepository(
        db: Db,
        workspaceId: number,
        key: string,
        signal: AbortSignal | undefined,
    ): Promise<{ readonly repoRoot: string; readonly repoRel: string } | null> {
        const root = await GitMembership.#loadWorkspaceRoot(db, workspaceId);
        if (root === null) return null;
        const policy = GitMembership.#policyFailClosed();
        if (policy.mode === "none") return null;
        if (policy.mode === "confined") {
            if (!(await ProjectRootPolicy.isWithinDirectory(policy.base, root))) return null;
            if (GitMembership.#isOutsidePattern(key) || !(await ProjectRootPolicy.isWithinDirectory(root, resolve(root, key)))) {
                return null;
            }
        }
        const rootRepository = await GitMembership.#activeAutomaticRepository(db, workspaceId, root, signal);
        const keyRepository = await GitMembership.#governingRepository(db, workspaceId, root, key, signal);
        if (keyRepository === null || keyRepository === rootRepository) return null;
        const tracked = await GitMembership.#projectMembers(root, keyRepository, signal);
        if (!tracked.includes(key)) return null;
        const rawRel = relative(root, keyRepository).replaceAll("\\", "/");
        const repoRel = Namespace.canonicalize(rawRel, root) ?? rawRel;
        return { repoRoot: keyRepository, repoRel };
    }

    static async #gitRuleRepository(
        root: string,
        pattern: string,
        gitAllowed: boolean,
        rootRepository: string | null,
        policy: ParsedProjectRootPolicy,
        signal: AbortSignal | undefined,
    ): Promise<string | null> {
        if (!gitAllowed) return null;
        if (isGitRule(pattern)) {
            const inner = gitInnerPattern(pattern);
            const staticPrefix = ProjectRootPolicy.staticPrefixOfGlob(inner);
            if (policy.mode === "confined") {
                if (GitMembership.#isOutsidePattern(inner)) return null;
                if (staticPrefix.length > 0 && !(await ProjectRootPolicy.isWithinDirectory(root, resolve(root, staticPrefix)))) {
                    return null;
                }
            }
            const absTarget = staticPrefix.length === 0 ? root : resolve(root, staticPrefix);
            const targetStat = await stat(absTarget).catch(() => null);
            const lookupDir = targetStat?.isDirectory() === true
                ? absTarget
                : targetStat?.isFile() === true
                    ? dirname(absTarget)
                    : null;
            if (lookupDir === null) return null;
            const { repository } = await GitMembership.#automaticRepository(lookupDir, signal, root);
            if (repository === null) return null;
            if (
                inner !== "**"
                && staticPrefix.length > 0
                && lookupDir !== repository
                && !(await ProjectRootPolicy.isWithinDirectory(repository, lookupDir))
            ) {
                return null;
            }
            return repository;
        }
        if (pattern === "**" || pattern.endsWith("/**")) {
            const dirKey = pattern === "**" ? "." : pattern.slice(0, -3);
            if (dirKey.length > 0 && !PathSyntax.hasGlob(dirKey)) {
                const absDir = resolve(root, dirKey);
                if ((await stat(absDir).catch(() => null))?.isDirectory() === true) {
                    const { repository } = await GitMembership.#automaticRepository(absDir, signal, root);
                    if (repository !== null && absDir === repository) {
                        if (pattern === "**" || pattern.startsWith("../") || repository !== rootRepository) {
                            return repository;
                        }
                    }
                }
            }
        }
        return null;
    }

    static async scanPattern(
        db: Db,
        workspaceId: number,
        root: string,
        pattern: string,
        signal: AbortSignal | undefined,
    ): Promise<string[]> {
        return (await GitMembership.previewPattern(db, workspaceId, root, pattern, signal)).files;
    }

    // {§membership} (#1897) Preview one include pattern alongside its single-authority resolution strategy
    // (`git` via `git ls-files` + repo path vs. filesystem `glob`).
    static async previewPattern(
        db: Db,
        workspaceId: number,
        root: string,
        pattern: string,
        signal: AbortSignal | undefined,
    ): Promise<{ readonly files: string[]; readonly resolution: "git" | "glob"; readonly repository: string | null }> {
        const wsEnv = await WorkspaceConfig.resolve(db, workspaceId);
        const gitAllowed = wsEnv.PLURNK_SERVICE_GIT_ALLOWED === "1";
        const policy = GitMembership.#policyFailClosed();
        const rootRepository = gitAllowed
            ? (await GitMembership.#automaticRepository(root, signal)).repository
            : null;
        const isUnrootedHome = rootRepository === null && resolve(root) === new HostPaths().home;
        const files = await GitMembership.#scanIncluded(root, [pattern], signal, gitAllowed, rootRepository, isUnrootedHome);
        const gitRepo = await GitMembership.#gitRuleRepository(root, pattern, gitAllowed, rootRepository, policy, signal);
        if (gitRepo !== null) {
            const rawRel = relative(root, gitRepo).replaceAll("\\", "/");
            const repoRel = rawRel.length === 0 ? "." : (Namespace.canonicalize(rawRel, root) ?? rawRel);
            return { files, resolution: "git", repository: repoRel };
        }
        return { files, resolution: "glob", repository: null };
    }

    // Which of `paths` the active workspace ignore stack (`.ignore` > `.gitignore`) ignores, in at most
    // one `git check-ignore` pass per governing repository.
    static async ignoredSubset(db: Db, workspaceId: number, paths: readonly string[], signal: AbortSignal | undefined): Promise<Set<string>> {
        const ignored = new Set<string>();
        if (paths.length === 0) return ignored;
        const root = await GitMembership.#loadWorkspaceRoot(db, workspaceId);
        if (root === null) return ignored;
        const wsEnv = await WorkspaceConfig.resolve(db, workspaceId);
        const gitAllowed = wsEnv.PLURNK_SERVICE_GIT_ALLOWED === "1";
        const repoByDir = new Map<string, string | null>();
        const itemsByRepo = new Map<string | null, Array<{ readonly key: string; readonly isDir: boolean }>>();
        for (const key of paths) {
            let repository: string | null = null;
            if (gitAllowed) {
                const dir = await GitMembership.#governingDirectory(root, key);
                const cached = repoByDir.get(dir);
                if (cached !== undefined) {
                    repository = cached;
                } else {
                    repository = (await GitMembership.#automaticRepository(dir, signal, root)).repository;
                    repoByDir.set(dir, repository);
                }
            }
            const isDir = (await stat(resolve(root, key)).catch(() => null))?.isDirectory() === true;
            let items = itemsByRepo.get(repository);
            if (items === undefined) {
                items = [];
                itemsByRepo.set(repository, items);
            }
            items.push({ key, isDir });
        }
        for (const [repository, items] of itemsByRepo) {
            const { decisions } = await GitMembership.#evaluateWorkspaceIgnoreBatch(
                root,
                repository,
                items,
                signal,
            );
            for (const [key, decision] of decisions) {
                if (decision?.ignored === true) ignored.add(key);
            }
        }
        return ignored;
    }

    // One `git check-ignore --stdin -z` pass over repository paths, verbose when the rule that matched is wanted.
    static async #checkIgnore(repository: string, paths: readonly string[], verbose: boolean, signal: AbortSignal | undefined): Promise<string> {
        const child = spawn("git", ["check-ignore", ...(verbose ? ["-v"] : []), "-z", "--stdin"], {
            cwd: repository, env: hermeticGitEnv(repository), signal, stdio: ["pipe", "pipe", "pipe"],
        });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
        child.stdin.end(`${paths.join("\0")}\0`);
        const code = await new Promise<number | null>((settle, reject) => {
            child.once("error", reject);
            child.once("close", settle);
        });
        // 0: some path matched; 1: none did. Anything else is a failed subprocess.
        if (code !== 0 && code !== 1) {
            const stderr = Buffer.concat(err).toString("utf8").trim();
            if (/is in submodule/u.test(stderr)) {
                if (paths.length <= 1) return "";
                const parts: string[] = [];
                for (const p of paths) {
                    const single = await GitMembership.#checkIgnore(repository, [p], verbose, signal);
                    if (single.length > 0) parts.push(single);
                }
                return parts.join("");
            }
            throw new Error(`git check-ignore failed (${code}): ${stderr}`);
        }
        return Buffer.concat(out).toString("utf8");
    }

    // Targeted definition scan (SPEC {§membership} `include`) — enumerate disk files
    // matching {§find} (the pattern bounds the
    // traversal; never a blind fs-walk). Files only — directories aren't members.
    // Workspace-relative paths, the same shape as git ls-files.
    static async #scanIncluded(
        root: string,
        patterns: string[],
        signal: AbortSignal | undefined,
        gitAllowedOverride?: boolean,
        rootRepositoryOverride?: string | null,
        isUnrootedHome = false,
        respectIgnore = false,
    ): Promise<string[]> {
        const policy = GitMembership.#policyFailClosed();
        if (policy.mode === "none") return [];
        if (policy.mode === "confined" && !(await ProjectRootPolicy.isWithinDirectory(policy.base, root))) return [];
        const matches = new Set<string>();
        const gitAllowed = gitAllowedOverride ?? (process.env.PLURNK_SERVICE_GIT_ALLOWED === "1");
        let rootRepository: string | null | undefined = rootRepositoryOverride;
        for (const pattern of patterns) {
            if (pattern === "**/AGENTS.md" || pattern === "**/AGENTS.local.md") {
                const targetName = pattern === "**/AGENTS.local.md" ? "AGENTS.local.md" : "AGENTS.md";
                for (const matched of await GitMembership.#scanInstructionPattern(root, targetName, signal, isUnrootedHome)) {
                    matches.add(matched);
                }
                continue;
            }
            if (isGitRule(pattern)) {
                const repository = await GitMembership.#gitRuleRepository(root, pattern, gitAllowed, null, policy, signal);
                if (repository === null) continue;
                const inner = gitInnerPattern(pattern);
                for (const tracked of await GitMembership.#projectMembers(root, repository, signal)) {
                    if (inner === "**" || PathGlob.matches(tracked, inner, { dot: true })) {
                        matches.add(tracked);
                    }
                }
                continue;
            }
            const staticPrefix = ProjectRootPolicy.staticPrefixOfGlob(pattern);
            if (policy.mode === "confined") {
                if (GitMembership.#isOutsidePattern(pattern)) continue;
                if (staticPrefix.length > 0 && !(await ProjectRootPolicy.isWithinDirectory(root, resolve(root, staticPrefix)))) {
                    continue;
                }
            }
            if (gitAllowed && (pattern === "**" || pattern.endsWith("/**"))) {
                const dirKey = pattern === "**" ? "." : pattern.slice(0, -3);
                if (dirKey.length > 0 && !PathSyntax.hasGlob(dirKey)) {
                    const absDir = resolve(root, dirKey);
                    if ((await stat(absDir).catch(() => null))?.isDirectory() === true) {
                        const { repository } = await GitMembership.#automaticRepository(absDir, signal, root);
                        if (repository !== null && absDir === repository) {
                            if (pattern === "**") {
                                for (const tracked of await GitMembership.#projectMembers(root, repository, signal)) {
                                    matches.add(tracked);
                                }
                                continue;
                            }
                            if (!pattern.startsWith("../") && rootRepository === undefined) {
                                rootRepository = gitAllowed
                                    ? (await GitMembership.#automaticRepository(root, signal)).repository
                                    : null;
                            }
                            if (pattern.startsWith("../") || repository !== rootRepository) {
                                for (const tracked of await GitMembership.#projectMembers(root, repository, signal)) {
                                    matches.add(tracked);
                                }
                                continue;
                            }
                        }
                    }
                }
            }
            const staticDir = staticPrefix.length === 0 ? root : resolve(root, staticPrefix);
            for await (const rawRel of PathGlob.iterate(pattern, root, staticDir, { respectIgnore })) {
                if (signal?.aborted) return [...matches];
                const rel = Namespace.canonicalize(rawRel, root);
                if (rel === null) continue;
                if (policy.mode === "confined") {
                    if (GitMembership.#isOutsidePattern(rel)) continue;
                    if (!(await ProjectRootPolicy.isWithinDirectory(root, resolve(root, rel)))) continue;
                }
                try {
                    if ((await stat(resolve(root, rel))).isFile()) matches.add(rel);
                } catch {
                    // raced away between glob and stat — not a member
                }
            }
        }
        return [...matches];
    }

    // Creation records store canonical paths in the `glob` column, but their contract is exact.
    // Never reinterpret legal path metacharacters as patterns when restoring creation provenance.
    static async #scanCreations(
        root: string,
        keys: string[],
        signal: AbortSignal | undefined,
    ): Promise<string[]> {
        const policy = GitMembership.#policyFailClosed();
        if (policy.mode === "none") return [];
        if (policy.mode === "confined" && !(await ProjectRootPolicy.isWithinDirectory(policy.base, root))) return [];
        const matches: string[] = [];
        for (const key of keys) {
            if (signal?.aborted) break;
            if (policy.mode === "confined") {
                if (GitMembership.#isOutsidePattern(key)) continue;
                if (!(await ProjectRootPolicy.isWithinDirectory(root, resolve(root, key)))) continue;
            }
            try {
                if ((await stat(resolve(root, key))).isFile()) matches.push(key);
            } catch (cause) {
                if (errnoCode(cause) !== "ENOENT") throw cause;
            }
        }
        return matches;
    }

    // Full membership + materialization pass for a session. Registers git members,
    // then materializes each active on-disk member as an entry
    // through writeEntry. Called at packet-composition time (Engine.runTurn) per
    // D5. No-ops on headless / non-git workspaces.
    static async indexGitMembership(ctx: PlurnkSchemeContext): Promise<FsDivergence[]> {
        let passes = GitMembership.#indexPasses.get(ctx.db);
        if (passes === undefined) {
            passes = new Map();
            GitMembership.#indexPasses.set(ctx.db, passes);
        }
        const existing = passes.get(ctx.workspaceId);
        if (existing !== undefined) return existing;
        const run = GitMembership.#indexGitMembershipUnlocked(ctx);
        passes.set(ctx.workspaceId, run);
        const clear = (): void => {
            if (passes?.get(ctx.workspaceId) === run) passes.delete(ctx.workspaceId);
        };
        // The caller owns `run` and its exact rejection. Cleanup observes both
        // settlements without creating a detached rejecting `finally()` clone.
        void run.then(clear, clear);
        return run;
    }

    // {§membership} (#568): one notice per refused repository per workspace, re-announced only
    // when the declared key changes or after the refusal clears.
    static #announcedRefusals = new WeakMap<Db, Map<number, string>>();

    static #announceRefusal(ctx: PlurnkSchemeContext, refusedFilter: string | undefined): void {
        let announced = GitMembership.#announcedRefusals.get(ctx.db);
        if (announced === undefined) {
            announced = new Map();
            GitMembership.#announcedRefusals.set(ctx.db, announced);
        }
        if (refusedFilter === undefined) {
            announced.delete(ctx.workspaceId);
            return;
        }
        if (announced.get(ctx.workspaceId) === refusedFilter) return;
        announced.set(ctx.workspaceId, refusedFilter);
        ctx.pushNotice?.({
            source: "engine:membership",
            kind: "git_inspection_refused",
            level: "warn",
            message: `Repository config declares ${refusedFilter}; automatic Git status and Git membership are skipped.`,
        });
    }

    static async #indexGitMembershipUnlocked(ctx: PlurnkSchemeContext): Promise<FsDivergence[]> {
        const root = await GitMembership.#loadWorkspaceRoot(ctx.db, ctx.workspaceId);
        if (root === null) return [];
        const resolution = await GitMembership.#reconcileGitMembership(ctx.db, ctx.workspaceId, ctx.signal);
        GitMembership.#announceRefusal(ctx, resolution.refusedFilter);
        const deletedPaths = [...new Set(resolution.removed.map((d) => d.pathname))];
        const writtenPaths: string[] = [];
        const divergences: FsDivergence[] = [...resolution.removed];
        const identities = new Map<string, Promise<string>>();
        for (const pathname of resolution.members) {
            const divergence = await MembershipMaterialization.materializeMember(pathname, root, ctx, identities);
            if (divergence !== null) {
                divergences.push(divergence);
                if (divergence.after === "") deletedPaths.push(divergence.pathname);
                else writtenPaths.push(divergence.pathname);
            }
        }
        const [firstWritten, ...restWritten] = [...new Set(writtenPaths)];
        if (firstWritten !== undefined) {
            ctx.fileChangedNotify?.({
                workspaceId: ctx.workspaceId,
                paths: [firstWritten, ...restWritten],
                source: "external",
                event: "write",
            });
        }
        const [firstDeleted, ...restDeleted] = [...new Set(deletedPaths)];
        if (firstDeleted !== undefined) {
            ctx.fileChangedNotify?.({
                workspaceId: ctx.workspaceId,
                paths: [firstDeleted, ...restDeleted],
                source: "external",
                event: "delete",
            });
        }
        return divergences;
    }
}
