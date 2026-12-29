// {§membership} {§tools-resource-materialization} Shared desired-state and attribution helpers for the
// workspace `members` family so cold workspaces, warm workspaces, standalone Engine callers,
// PacketBuilder (`## Members`), and WorkspaceFiles (`WorkspaceFileSummary.rule`) resolve one contract.

import {
    PathSyntax,
    isRecord,
    type FunctionalityServiceDefinition,
} from "@plurnk/plurnk-contracts";
import { ConfigurationError, Knob, ResourceEnvironment } from "@plurnk/plurnk-meta";
import type { Db } from "../sql/Db.ts";
import type { OverlayRow } from "./git-membership.ts";
import Namespace from "../sql/namespace.ts";
import PathGlob from "../sql/PathGlob.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";

export const MEMBERS_FAMILY = "members";
export const MEMBERS_OWNER = "@plurnk/plurnk-core/members";
export const AUTO_ADD_KEY = "PLURNK_MEMBERS_AUTO_ADD";
const PREFIX = "PLURNK_MEMBERS_";
const ALIAS = /^[a-z][a-z0-9-]*$/u;

type MembersProvenance = {
    readonly kind: "host-configuration" | "client-action" | "model-proposal";
};

export type MembersDefinition = {
    readonly glob: string;
    readonly provenance?: MembersProvenance;
};

export type MembersSource = "members" | "model";

export const isExclusion = (glob: string): boolean => glob.startsWith("!");
export const patternOf = (glob: string): string => (isExclusion(glob) ? glob.slice(1) : glob);
export const isGitRule = (pattern: string): boolean => pattern.startsWith("git:");
export const gitInnerPattern = (pattern: string): string => pattern.slice(4);

export const outsideRoot = (pattern: string): boolean => {
    const target = isGitRule(pattern) ? gitInnerPattern(pattern) : pattern;
    return (
        target.startsWith("/")
        || target === ".."
        || target.startsWith("../")
        || target.includes("/../")
        || target.endsWith("/..")
    );
};

// {§tools-resource-materialization} {§fs-namespace} Canonicalize a glob or `git:<glob>` against the workspace root.
export const keyPattern = (pattern: string, root: string | null): string => {
    if (isGitRule(pattern)) {
        const inner = gitInnerPattern(pattern).trim();
        if (inner === "." || inner === "./" || inner === "**") return "git:**";
        const canonical = (root === null ? null : Namespace.canonicalize(inner, root)) ?? inner;
        return canonical === "." || canonical.length === 0 ? "git:**" : `git:${canonical}`;
    }
    return (root === null ? null : Namespace.canonicalize(pattern, root)) ?? pattern;
};

const sourceOf = (definition: MembersDefinition): MembersSource =>
    definition.provenance?.kind === "model-proposal" ? "model" : "members";

export const rowOf = (definition: MembersDefinition, root: string | null): OverlayRow => ({
    effect: isExclusion(definition.glob) ? "exclude" : "include",
    glob: keyPattern(patternOf(definition.glob), root),
    source: sourceOf(definition),
});

export const validateMembersGlobSyntax = (
    rawGlob: string,
): { readonly ok: true } | { readonly ok: false; readonly detail: string; readonly recovery: string } => {
    const trimmed = rawGlob.trim();
    const pat = patternOf(trimmed);
    if (pat.length === 0) {
        return {
            ok: false,
            detail: `'${rawGlob}' names no pattern; \`!\` alone excludes nothing.`,
            recovery: "Name a pattern such as `docs/**`, `git:**`, or `!**/*.lock`.",
        };
    }
    if (isExclusion(trimmed) && isGitRule(pat)) {
        return {
            ok: false,
            detail: `'${rawGlob}' cannot negate a git: rule; exclusions match file paths.`,
            recovery: "Use a path exclusion such as `!docs/**` or disable `git:**`.",
        };
    }
    if (isGitRule(pat) && gitInnerPattern(pat).trim().length === 0) {
        return {
            ok: false,
            detail: `'${rawGlob}' names no path or pattern after 'git:'.`,
            recovery: "Use `git:**` for the project repository or `git:sub/**` for a nested repository.",
        };
    }
    return { ok: true };
};

// {§tools-resource-materialization} — each `PLURNK_MEMBERS_<alias>=<glob>` is one service definition named by
// its glob; the environment key is its provenance. Two keys naming one glob fail by name.
export const serviceMembers = (
    environ: NodeJS.ProcessEnv = process.env,
): FunctionalityServiceDefinition<MembersDefinition>[] => {
    if (environ[AUTO_ADD_KEY] !== undefined) Knob.flag(AUTO_ADD_KEY, environ);
    const environment = new ResourceEnvironment(PREFIX, { controls: ["AUTO_ADD"], settings: [] }, environ);
    const declared = new Map<string, string>();
    return [...environment.definitions].map(([alias, { key, value }]) => {
        const glob = value.trim();
        if (!ALIAS.test(alias)) throw new ConfigurationError(key, `${key} names an invalid members alias '${alias}'.`);
        const syntax = validateMembersGlobSyntax(glob);
        if (!syntax.ok) {
            if (patternOf(glob).length === 0) {
                throw new ConfigurationError(key, `${key} names no pattern.`);
            }
            throw new ConfigurationError(key, `${key}: ${syntax.detail}`);
        }
        const earlier = declared.get(glob);
        if (earlier !== undefined) throw new ConfigurationError(key, `${key} repeats the definition '${glob}' of ${earlier}.`);
        declared.set(glob, key);
        const posture = environment.posture(alias);
        return {
            alias: glob,
            definition: { glob, provenance: { kind: "host-configuration" } } satisfies MembersDefinition,
            enabled: posture === "active",
            ...(posture === "opt-in" ? { posture: "opt-in" as const } : {}),
            provenance: { kind: "environment", source: key },
        };
    });
};

const parsePersistedDefinitions = (
    rawState: string | undefined,
): Readonly<Record<string, { readonly origin?: unknown; readonly enabled?: unknown; readonly definition?: unknown }>> | null => {
    if (rawState === undefined) return null;
    try {
        const parsed: unknown = JSON.parse(rawState);
        if (isRecord(parsed) && isRecord(parsed.definitions)) {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- structurally guarded record
            return parsed.definitions as Readonly<Record<string, { readonly origin?: unknown; readonly enabled?: unknown; readonly definition?: unknown }>>;
        }
    } catch {
        // fail closed if malformed
    }
    return null;
};

// {§membership} {§tools-resource-materialization} Effective overlay rows for a workspace whether resident or cold:
// merges host `PLURNK_MEMBERS_*` definitions, durable `workspace_module_state` overrides, any standalone
// `workspace_constraints` rows, and uncovered `source = 'create'` file creation records.
export const effectiveMembersOverlayRows = async (
    db: Db,
    workspaceId: number,
    root: string | null,
    storedConstraints?: readonly OverlayRow[],
): Promise<OverlayRow[]> => {
    const [stored, wsEnv, stateRow] = await Promise.all([
        storedConstraints === undefined
            ? db.crud_list_workspace_constraints.all<OverlayRow>({ workspace_id: workspaceId })
            : Promise.resolve(storedConstraints),
        WorkspaceConfig.resolve(db, workspaceId),
        db.workspace_module_state_get.get<{ state: string }>({
            workspace_id: workspaceId,
            namespace_owner: MEMBERS_OWNER,
        }),
    ]);

    let hostDefs: FunctionalityServiceDefinition<MembersDefinition>[] = [];
    try {
        hostDefs = serviceMembers(wsEnv);
    } catch (cause) {
        if (!(cause instanceof ConfigurationError)) throw cause;
        return [...stored];
    }

    const persistedDefs = parsePersistedDefinitions(stateRow?.state);
    const familyMap = new Map<string, OverlayRow>();
    const admitRow = (row: OverlayRow): void => {
        const key = `${row.effect}\0${row.glob}`;
        const current = familyMap.get(key);
        if (current === undefined || (current.source === "model" && row.source === "members")) {
            familyMap.set(key, row);
        }
    };

    if (persistedDefs !== null) {
        for (const base of hostDefs) {
            const override = persistedDefs[base.alias];
            const enabled = override !== undefined && typeof override.enabled === "boolean"
                ? override.enabled
                : base.enabled;
            if (enabled) {
                admitRow(rowOf(base.definition, root));
            }
        }
        for (const [alias, record] of Object.entries(persistedDefs)) {
            if (record.origin !== "workspace" || record.enabled !== true) continue;
            const defObj = isRecord(record.definition) ? record.definition : null;
            const glob = typeof defObj?.glob === "string" ? defObj.glob : alias;
            const provKind = isRecord(defObj?.provenance) && defObj.provenance.kind === "model-proposal"
                ? "model-proposal"
                : "client-action";
            admitRow(rowOf({ glob, provenance: { kind: provKind } }, root));
        }
        const createRows = stored.filter(
            (r) =>
                r.source === "create"
                && !Object.hasOwn(persistedDefs, r.glob)
                && !Object.hasOwn(persistedDefs, PathGlob.escape(r.glob)),
        );
        return [...createRows, ...familyMap.values()];
    }

    for (const row of stored) {
        if (row.source === "members" || row.source === "model") {
            admitRow(row);
        }
    }
    for (const base of hostDefs) {
        if (base.enabled) {
            admitRow(rowOf(base.definition, root));
        }
    }
    const createRows = stored.filter((r) => r.source === "create");
    return [...createRows, ...familyMap.values()];
};

export const effectiveMembersRuleCount = async (
    db: Db,
    workspaceId: number,
    root: string | null,
): Promise<number> => {
    const rows = await effectiveMembersOverlayRows(db, workspaceId, root);
    const seen = new Set<string>();
    for (const row of rows) {
        const canonical = row.source === "create" ? PathGlob.escape(row.glob) : row.glob;
        seen.add(`${row.effect}\0${canonical}`);
    }
    return seen.size;
};

// {§workspace-files} Deterministic attribution from one workspace member path to its governing `members` rule:
// exact path rule > specific pattern / scoped git:<dir> rule > **/AGENTS(.local).md > creation rule > git:**.
export const governingRuleOf = (
    pathname: string,
    scans: ReadonlyMap<string, readonly string[]>,
    tracked: ReadonlySet<string>,
    creationKeys: ReadonlySet<string>,
): string => {
    for (const [pattern, paths] of scans) {
        if (!isGitRule(pattern) && !PathSyntax.hasGlob(pattern) && paths.includes(pathname)) {
            return pattern;
        }
    }
    for (const [pattern, paths] of scans) {
        if (
            pattern !== "git:**"
            && pattern !== "**/AGENTS.md"
            && pattern !== "**/AGENTS.local.md"
            && paths.includes(pathname)
        ) {
            return pattern;
        }
    }
    if (scans.get("**/AGENTS.local.md")?.includes(pathname)) {
        return "**/AGENTS.local.md";
    }
    if (scans.get("**/AGENTS.md")?.includes(pathname)) {
        return "**/AGENTS.md";
    }
    if (creationKeys.has(pathname)) {
        return PathGlob.escape(pathname);
    }
    if (scans.get("git:**")?.includes(pathname) || tracked.has(pathname)) {
        return "git:**";
    }
    return PathGlob.escape(pathname);
};
