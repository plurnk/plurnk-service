// {§skills-module} {§mcp-declarative-skills} — standard Agent Skills as one workspace Functionality
// family. Configuration roots are inputs; live references and fetched sources
// belong to workspace definitions, never to an installation scope.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SkillDirectory, type ProvidedSkillsSeam, type SkillTree } from "@plurnk/plurnk-agent-skills";
import {
    SKILL_WORKSPACE_SOURCES,
    errnoCode,
    Problems,
    SKILL_NAME,
    Validator,
    type ApplicationSkillsPolicy,
    type FunctionalityCaller,
    type FunctionalityCandidate,
    type FunctionalityDiscoverQuery,
    type FunctionalityIdentity,
    type FunctionalityOrigin,
    type FunctionalityProvenance,
    type JsonSchema,
    type SkillDefinition,
    type SkillWorkspaceSource,
    type FunctionalityDefinitionSource,
    type FunctionalityFamilyHandle,
    type FunctionalityPreparation,
    type FunctionalityPrepared,
    type FunctionalityPreparedDefinition,
    type FunctionalityScope,
    type FunctionalityServiceDefinition,
    type WorkspaceCapabilityIdentity,
    isRecord,
    parseFunctionalityProvenance,
} from "@plurnk/plurnk-contracts";
import {
    ConfigurationError,
    Knob,
    ResourceEnvironment,
    isLexicallyWithinDirectory,
    isWithinDirectory,
    parseHostPatterns,
    prepareFunctionalityDefinitions,
    resolveFunctionalityPaths,
    unavailableFunctionalityAliases,
} from "@plurnk/plurnk-meta";
import type {
    FunctionalityAdapter,
    FunctionalityDiscovery,
    ModuleSetupSeam,
    WorkspacePaths,
} from "@plurnk/plurnk-modules";
import LazyMcpSkillTree from "./LazyMcpSkillTree.ts";
import SkillSource, { isFile, isInsidePath, type GitEgressPolicy, type LocatedSource } from "./SkillSource.ts";
import { SkillsActionError, actionError, messageOf } from "./problems.ts";

const SKILLS_FAMILY = "skills";
const SKILLS_OWNER = "@plurnk/plurnk-skills";
const DEFINITION = { $ref: "https://schemas.plurnk.xyz/v0/SkillDefinition.json" } as const satisfies JsonSchema;
export type SourceSeam = Pick<
    ModuleSetupSeam,
    "workspacePaths" | "servicePaths" | "workspaceStateDirectory" | "serviceStateDirectory" | "operatorEnvironment" | "invokeModuleAction"
> & ProvidedSkillsSeam;

interface Installed {
    readonly name: string;
    readonly dir: string;
    readonly file: string;
}

interface DeclaredMcpSkill {
    readonly alias: string;
    readonly server: string;
    readonly source: string;
    readonly sha256?: string;
    readonly origin: FunctionalityOrigin;
    readonly provenance: FunctionalityProvenance;
}

const SHA256_HEX = /^[0-9a-f]{64}$/u;

interface Snapshot {
    readonly signature: string;
    readonly trees: ReadonlyMap<string, SkillTree>;
    readonly definitions: ReadonlyMap<string, SkillDefinition>;
    readonly exemptAliases: ReadonlySet<string>;
    // Aliases whose last preparation was unavailable; an unchanged one stays
    // unavailable under a client's reject policy unless it is the retried alias.
    readonly unavailable: readonly string[];
}

interface SharedMaterializedMeta {
    readonly commit: string | null;
    readonly skills: readonly string[];
    readonly ambiguous: Readonly<Record<string, number>>;
    readonly invalid: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
}

export interface HostLocalSkillTree {
    readonly tree: SkillDirectory;
    readonly canonicalPath: string;
}

const environment = (env: NodeJS.ProcessEnv = process.env): ResourceEnvironment => new ResourceEnvironment(
    "PLURNK_SKILLS_",
    {
        controls: ["FETCH_TIMEOUT_MS", "WORKSPACE_SOURCES", "PUBLIC_ONLY", "HTTPS_ONLY", "HOSTS"],
        settings: [],
        aliasPattern: SKILL_NAME,
    },
    env,
);

// {§skills-module} — source kinds admitted for non-operator (workspace/service) skill additions and discovery.
export const workspaceSources = (env: NodeJS.ProcessEnv = process.env): readonly SkillWorkspaceSource[] => {
    const raw = Knob.list("PLURNK_SKILLS_WORKSPACE_SOURCES", env);
    const seen = new Set<SkillWorkspaceSource>();
    for (const token of raw) {
        const matched = SKILL_WORKSPACE_SOURCES.find((item) => item === token);
        if (matched === undefined) {
            throw new ConfigurationError(
                "PLURNK_SKILLS_WORKSPACE_SOURCES",
                `PLURNK_SKILLS_WORKSPACE_SOURCES names unknown source kind '${token}'; each entry must be one of ${SKILL_WORKSPACE_SOURCES.join(", ")}.`,
            );
        }
        seen.add(matched);
    }
    return [...seen];
};

// {§skills-module} — public HTTPS-only git URLs and credential-free git fetches for non-operator sources.
export const publicOnly = (env: NodeJS.ProcessEnv = process.env): boolean =>
    Knob.flag("PLURNK_SKILLS_PUBLIC_ONLY", env);

export const httpsOnly = (env: NodeJS.ProcessEnv = process.env): boolean =>
    env.PLURNK_SKILLS_HTTPS_ONLY === undefined || env.PLURNK_SKILLS_HTTPS_ONLY === ""
        ? false
        : Knob.flag("PLURNK_SKILLS_HTTPS_ONLY", env);

export const skillsHosts = (env: NodeJS.ProcessEnv = process.env): readonly string[] | null =>
    parseHostPatterns(env.PLURNK_SKILLS_HOSTS, "PLURNK_SKILLS_HOSTS");

export const skillsPolicy = (env: NodeJS.ProcessEnv = process.env): ApplicationSkillsPolicy => {
    const requireHttps = httpsOnly(env);
    const hosts = skillsHosts(env);
    return {
        workspaceSources: workspaceSources(env),
        publicOnly: publicOnly(env),
        ...(requireHttps ? { httpsOnly: true } : {}),
        ...(hosts === null ? {} : { hosts }),
    };
};

export const serviceSkills = (env: NodeJS.ProcessEnv = process.env): ReadonlyMap<string, SkillDefinition> => {
    const definitions = new Map<string, SkillDefinition>();
    for (const [alias, { key, value }] of environment(env).definitions) {
        let definition: SkillDefinition;
        try {
            definition = Validator.assertSkillDefinition(JSON.parse(value));
        } catch (cause) {
            throw new ConfigurationError(key, `${key} must contain a complete SkillDefinition.`, { cause });
        }
        if (definition.source === undefined) throw new ConfigurationError(key, `${key}: a configured skill requires a source.`);
        if (definition.commit !== undefined) throw new ConfigurationError(key, `${key}: commit is service-recorded; configure a Git ref.`);
        try {
            const mcp = SkillSource.mcp(definition.source);
            const remote = mcp === null ? SkillSource.remote(definition.source) : null;
            if (definition.ref !== undefined && remote === null) throw new Error("A ref names a branch or tag of a git source.");
        } catch (cause) {
            throw new ConfigurationError(key, `${key}: invalid skill source or ref.`, { cause });
        }
        definitions.set(alias, definition);
    }
    return definitions;
};

// {§skills-module} {§host-resource-cache} — load active and opt-in host-configured local skill trees
// (folders and SKILL.md files; excluding disabled, Git, MCP, and archive sources) for host.db pre-warming.
export const loadHostLocalSkillTrees = async (
    env: NodeJS.ProcessEnv = process.env,
    options: { readonly strict?: boolean } = {},
): Promise<ReadonlyMap<string, HostLocalSkillTree>> => {
    let settings: ReturnType<typeof environment>;
    let configured: ReadonlyMap<string, SkillDefinition>;
    try {
        settings = environment(env);
        configured = serviceSkills(env);
    } catch (cause) {
        if (options.strict === true) throw cause;
        return new Map();
    }
    const home = env.HOME ?? "";
    const localReader = new SkillSource(() => ({}), () => env);
    const trees = new Map<string, HostLocalSkillTree>();
    for (const [alias, definition] of configured) {
        const posture = settings.posture(alias);
        if (posture === "disabled" || definition.source === undefined) continue;
        if (SkillSource.classify(definition.source) !== "local") continue;
        const expanded = definition.source === "~" || definition.source.startsWith("~/")
            ? join(home, definition.source.slice(1))
            : definition.source;
        if (!isAbsolute(expanded)) continue;
        try {
            const located = await SkillSource.locate(definition.source, { projectRoot: null, home });
            if (located.kind !== "folder" && located.kind !== "skill-file") continue;
            const opened = await localReader.open(located);
            try {
                const matches = opened.skills.filter(({ name }) => name === alias);
                if (matches.length !== 1) {
                    if (options.strict === true) {
                        throw actionError("skill-not-found", 404, `'${definition.source}' carries no unique Agent Skill named '${alias}'.`, {
                            name: alias,
                            source: definition.source,
                            retryable: false,
                        });
                    }
                    continue;
                }
                await SkillSource.assertInward(matches[0].dir);
                const tree = await SkillDirectory.load(matches[0].dir);
                trees.set(alias, { tree, canonicalPath: tree.directory });
            } finally {
                await opened.close();
            }
        } catch (cause) {
            if (options.strict === true) throw cause;
        }
    }
    return trees;
};

export default class SkillsFunctionality implements FunctionalityAdapter<never, never, SkillDefinition, Snapshot> {
    readonly family = SKILLS_FAMILY;
    readonly aliasPattern = SKILL_NAME;
    readonly namespaceOwner = SKILLS_OWNER;
    readonly summary = "List or manage skills.";
    readonly definitionSchema: JsonSchema = DEFINITION;
    readonly example = { alias: "example-skill", source: "https://git.example/acme/skills.git" };
    readonly scopes = ["service", "workspace"] as const;
    readonly selectionScopes = ["session"] as const;
    readonly docsDir = resolve(import.meta.dirname, "..");
    readonly discovery: FunctionalityDiscovery = {
        inputs: ["source", "query"],
        required: ["source"],
        details: "`{\"discover\": \"<source>\"}` lists the Agent Skills one source carries (git URL, `<server>:///skills`, folder, `SKILL.md`, or `.zip`/`.tar` archive) with optional `query` filtering and `cursor`/`limit` pagination.",
    };

    readonly #seam: SourceSeam;
    readonly #env: NodeJS.ProcessEnv | undefined;
    readonly #source: SkillSource;
    readonly #snapshots = new Map<number, Snapshot>();
    readonly #exemptDefinitions = new Map<number, ReadonlyMap<string, SkillDefinition>>();
    readonly #declaredPins = new Map<number, ReadonlyMap<string, string>>();
    readonly #declaredPinSources = new Map<number, ReadonlyMap<string, string>>();
    readonly #sharedInFlight = new Map<string, Promise<SharedMaterializedMeta>>();
    #handle: FunctionalityFamilyHandle | null = null;

    constructor(seam: SourceSeam, options: { readonly env?: NodeJS.ProcessEnv } = {}) {
        this.#seam = seam;
        this.#env = options.env;
        this.#source = new SkillSource(() => seam.operatorEnvironment(), () => this.#effectiveEnv());
    }

    #effectiveEnv(): NodeJS.ProcessEnv {
        return this.#env ?? process.env;
    }

    // Reads the fetch deadline, confinement controls, and configured definitions without opening a source.
    static validateConfiguration(env: NodeJS.ProcessEnv = process.env): void {
        Knob.integer("PLURNK_SKILLS_FETCH_TIMEOUT_MS", 1, env);
        workspaceSources(env);
        publicOnly(env);
        httpsOnly(env);
        skillsHosts(env);
        serviceSkills(env);
    }

    static readonly loadHostLocalSkillTrees = loadHostLocalSkillTrees;

    // {§skills-module} {§operator-config-workspace-settings} — operator-enforced workspace skill policy.
    policy(): ApplicationSkillsPolicy {
        try {
            return skillsPolicy(this.#effectiveEnv());
        } catch {
            return { workspaceSources: [], publicOnly: true, httpsOnly: true, hosts: [] };
        }
    }

    async #pathsFor(identity: FunctionalityIdentity): Promise<WorkspacePaths> {
        return resolveFunctionalityPaths(this.#seam, identity, this.#effectiveEnv().HOME ?? "");
    }

    // {§mcp-declarative-skills} Query workspace-declared SEP-2640 MCP skills when the MCP module is mounted.
    async #readDeclaredMcpSkills(workspaceId: number): Promise<readonly DeclaredMcpSkill[]> {
        if (typeof this.#seam.invokeModuleAction !== "function") return [];
        let raw: unknown;
        try {
            raw = await this.#seam.invokeModuleAction(
                "workspace.mcp.declaredSkills",
                {},
                { scope: "workspace", workspaceId },
            );
        } catch {
            return [];
        }
        if (!isRecord(raw) || !Array.isArray(raw.skills)) return [];
        const out: DeclaredMcpSkill[] = [];
        for (const item of raw.skills) {
            if (!isRecord(item)) continue;
            const alias = typeof item.alias === "string" ? item.alias : "";
            const server = typeof item.server === "string" ? item.server : "";
            const source = typeof item.source === "string" ? item.source : "";
            if (alias.length === 0 || !SKILL_NAME.test(alias) || server.length === 0 || source.length === 0) continue;
            const sha256 = typeof item.sha256 === "string" && SHA256_HEX.test(item.sha256)
                ? item.sha256
                : undefined;
            const origin: FunctionalityOrigin =
                item.origin === "host" || item.origin === "service" || item.origin === "workspace" || item.origin === "session"
                    ? item.origin
                    : "workspace";
            const provenance: FunctionalityProvenance =
                parseFunctionalityProvenance(item.provenance) ?? { kind: "source", source };
            out.push({
                alias,
                server,
                source,
                ...(sha256 === undefined ? {} : { sha256 }),
                origin,
                provenance,
            });
        }
        return out;
    }

    #isExemptEntry(workspaceId: number, alias: string, entry: FunctionalityPreparedDefinition<SkillDefinition>): boolean {
        if (entry.origin !== undefined) {
            if (entry.origin !== "host") return false;
            if (!this.#exemptDefinitions.has(workspaceId)) return true;
        }
        return this.#isExemptDefinition(workspaceId, alias, entry.definition);
    }

    #isExemptDefinition(workspaceId: number, alias: string, definition: SkillDefinition): boolean {
        const exempt = this.#exemptDefinitions.get(workspaceId)?.get(alias);
        return exempt !== undefined && isDeepStrictEqual(exempt, definition);
    }

    // {§skills-module} {§skills-sources} — classify source lexically and enforce confinement BEFORE any stat/network I/O.
    async #assertWorkspaceSourcePolicy(
        source: string,
        paths: WorkspacePaths,
        scope?: FunctionalityScope,
    ): Promise<{ readonly kind: SkillWorkspaceSource; readonly egress: GitEgressPolicy }> {
        let policy: ApplicationSkillsPolicy;
        try {
            policy = skillsPolicy(this.#effectiveEnv());
        } catch (cause) {
            if (!(cause instanceof ConfigurationError)) throw cause;
            throw actionError(
                "configuration-invalid",
                503,
                `Skills confinement policy is invalid: ${cause.message}`,
                { key: cause.key, retryable: false },
                cause,
            );
        }
        const kind = SkillSource.classify(source);
        if (!policy.workspaceSources.includes(kind)) {
            throw actionError(
                "skill-source-forbidden",
                403,
                `Skill source kind '${kind}' is disabled for workspace definitions by operator policy.`,
                {
                    kind,
                    allowedSources: [...policy.workspaceSources],
                    retryable: false,
                },
            );
        }
        const egress: GitEgressPolicy = {
            publicOnly: policy.publicOnly,
            httpsOnly: policy.httpsOnly === true,
            hosts: policy.hosts ?? null,
        };
        if (kind === "git") {
            await SkillSource.assertGitEgressPolicy(source, egress);
        }
        if (kind === "local") {
            const confinement = paths.projectRootConfinement ?? "unrestricted";
            if (confinement === "none") {
                throw actionError(
                    "skill-source-forbidden",
                    403,
                    "Local filesystem skill sources are unavailable while project roots are disabled by operator policy.",
                    { kind, retryable: false },
                );
            }
            if (confinement === "confined") {
                if (scope === "service") {
                    throw actionError(
                        "skill-source-forbidden",
                        403,
                        "Local filesystem skill sources are unavailable at service scope under confined project-root policy.",
                        { kind, retryable: false },
                    );
                }
                if (paths.projectRoot === null) {
                    throw actionError(
                        "skill-source-forbidden",
                        403,
                        "Local filesystem skill sources require a workspace project root under confined operator policy.",
                        { kind, retryable: false },
                    );
                }
                if (source === "~" || source.startsWith("~/")) {
                    throw actionError(
                        "skill-source-forbidden",
                        403,
                        "Local skill source is outside the workspace project root.",
                        { kind, retryable: false },
                    );
                }
                const resolved = resolve(paths.projectRoot, source);
                if (!isLexicallyWithinDirectory(paths.projectRoot, resolved)) {
                    throw actionError(
                        "skill-source-forbidden",
                        403,
                        "Local skill source is outside the workspace project root.",
                        { kind, retryable: false },
                    );
                }
                if (!(await isWithinDirectory(paths.projectRoot, resolved))) {
                    throw actionError(
                        "skill-source-forbidden",
                        403,
                        "Local skill source is outside the workspace project root.",
                        { kind, retryable: false },
                    );
                }
            } else if (
                scope === "service"
                && source !== "~"
                && !source.startsWith("~/")
                && !isAbsolute(source)
            ) {
                throw actionError(
                    "source-invalid",
                    400,
                    `Relative skill source '${source}' requires a workspace project root.`,
                    { source, retryable: false },
                );
            }
        }
        return { kind, egress };
    }

    #assertConfinedLocalLocated(located: { readonly kind: string }, paths: WorkspacePaths): void {
        if ((paths.projectRootConfinement ?? "unrestricted") === "confined" && located.kind === "archive") {
            throw actionError(
                "skill-source-forbidden",
                403,
                "Local archive skill sources are disabled under confined operator policy.",
                { kind: "local", retryable: false },
            );
        }
    }

    attach(handle: FunctionalityFamilyHandle): void {
        this.#handle = handle;
    }

    trees(workspaceId: number): ReadonlyMap<string, SkillTree> {
        return this.#snapshots.get(workspaceId)?.trees ?? new Map();
    }

    async #installedIn(scope: string, dir: string): Promise<Installed[]> {
        let entries;
        try {
            entries = await readdir(dir, { withFileTypes: true });
        } catch (cause) {
            if (errnoCode(cause) === "ENOENT") return [];
            throw new Error(`read ${scope} Agent Skills directory ${dir} failed`, { cause });
        }
        const installed: Installed[] = [];
        for (const entry of entries.filter((candidate) => candidate.isDirectory() || candidate.isSymbolicLink())) {
            if (entry.name.startsWith(".") || !SKILL_NAME.test(entry.name)) continue;
            const file = join(dir, entry.name, "SKILL.md");
            if (await isFile(file)) installed.push({ name: entry.name, dir: join(dir, entry.name), file });
        }
        return installed.toSorted((left, right) => left.name.localeCompare(right.name));
    }

    // {§functionality-inspection} Nearer configuration roots shadow farther ones by skill name.
    // Project-root skills must physically resolve inside projectRoot (blocking symlink escapes).
    async #scan({ configurationRoots, projectRoot }: WorkspacePaths): Promise<Map<string, Installed>> {
        const union = new Map<string, Installed>();
        const canonicalProjectRoot = projectRoot === null ? null : await realpath(projectRoot).catch(() => null);
        for (const { scope, directory } of configurationRoots) {
            for (const installed of await this.#installedIn(scope, join(directory, "skills"))) {
                if (scope === "project") {
                    if (canonicalProjectRoot === null) continue;
                    const resolvedDir = await realpath(installed.dir).catch(() => null);
                    if (resolvedDir === null || !isInsidePath(canonicalProjectRoot, resolvedDir)) continue;
                }
                if (!union.has(installed.name)) union.set(installed.name, installed);
            }
        }
        return union;
    }

    async #signature(
        workspaceId: number,
        paths: WorkspacePaths,
        definitions: ReadonlyMap<string, SkillDefinition>,
        exemptAliases: ReadonlySet<string>,
    ): Promise<string> {
        const env = this.#effectiveEnv();
        const hash = createHash("sha256");
        for (const [name, tree] of await this.#seam.readProvidedSkills()) {
            hash.update(JSON.stringify([name, "host", tree.document.source]));
        }
        for (const { scope, directory } of paths.configurationRoots) {
            for (const installed of await this.#installedIn(scope, join(directory, "skills"))) {
                const identity = await Promise.all([realpath(installed.dir), readFile(installed.file, "utf8")])
                    .catch((cause: unknown) => [messageOf(cause)]);
                hash.update(JSON.stringify([installed.name, scope, ...identity]));
            }
        }
        const settings = environment(env);
        hash.update(JSON.stringify([...serviceSkills(env)]));
        hash.update(JSON.stringify(await this.#readDeclaredMcpSkills(workspaceId)));
        hash.update(JSON.stringify([...(this.#declaredPins.get(workspaceId) ?? [])]));
        hash.update(JSON.stringify({
            projectRootConfinement: paths.projectRootConfinement ?? "unrestricted",
            policy: this.policy(),
        }));
        for (const [alias, definition] of definitions) {
            hash.update(JSON.stringify([alias, definition, settings.posture(alias)]));
            if (definition.source === undefined) continue;
            try {
                const exempt = exemptAliases.has(alias);
                if (!exempt) {
                    await this.#assertWorkspaceSourcePolicy(definition.source, paths);
                }
                const located = await SkillSource.locate(definition.source, paths);
                if (!exempt) this.#assertConfinedLocalLocated(located, paths);
                if (located.kind === "mcp") {
                    const res = await this.#invokeMcpSkills(
                        workspaceId,
                        { server: located.server, skill: alias, verify: true },
                        definition.source,
                    );
                    hash.update(JSON.stringify(res));
                    continue;
                }
                if (located.kind !== "folder" && located.kind !== "skill-file") continue;
                const opened = await this.#source.open(located);
                try {
                    for (const found of opened.skills.filter(({ name }) => name === alias)) {
                        hash.update(JSON.stringify([await realpath(found.dir), await readFile(join(found.dir, "SKILL.md"), "utf8")]));
                    }
                    hash.update(JSON.stringify(opened.invalid));
                } finally { await opened.close(); }
            } catch (cause) {
                // The preparation reports the source failure; its fingerprint lets restoration trigger a retry.
                hash.update(messageOf(cause));
            }
        }
        return hash.digest("hex");
    }

    // {§skills-hotload} — skills placed, edited or deleted out of band are admitted before a turn
    // assembles its packet. Changed content republishes; otherwise the coordinator republishes only
    // when the skills it would publish differ from the published ones.
    async refreshIfChanged(identity: WorkspaceCapabilityIdentity): Promise<void> {
        const published = this.#snapshots.get(identity.workspaceId);
        if (published === undefined) return;
        const current = await this.#signature(
            identity.workspaceId,
            await this.#seam.workspacePaths(identity.workspaceId),
            published.definitions,
            published.exemptAliases,
        );
        if (this.#handle === null) throw new Error("Skills Functionality is not attached to its coordinator handle.");
        await this.#handle.refresh(identity, { gate: "none", ifChanged: current === published.signature });
    }

    async available(identity: FunctionalityIdentity): Promise<readonly FunctionalityServiceDefinition<SkillDefinition>[]> {
        const env = this.#effectiveEnv();
        SkillsFunctionality.validateConfiguration(env);
        const installedSkills = await this.#scan(await this.#pathsFor(identity));
        const settings = environment(env);
        const definitions = new Map<string, FunctionalityServiceDefinition<SkillDefinition>>();
        const exempt = new Map<string, SkillDefinition>();
        for (const name of (await this.#seam.readProvidedSkills()).keys()) {
            const def: SkillDefinition = {};
            const posture = settings.posture(name);
            definitions.set(name, { alias: name, definition: def, enabled: posture === "active", posture });
            exempt.set(name, structuredClone(def));
        }
        for (const { name, dir, file } of installedSkills.values()) {
            const def: SkillDefinition = { source: dir };
            const posture = settings.posture(name);
            definitions.set(name, {
                alias: name,
                definition: def,
                enabled: posture === "active",
                posture,
                provenance: { kind: "file", source: file },
            });
            exempt.set(name, structuredClone(def));
        }
        for (const [name, definition] of serviceSkills(env)) {
            const posture = settings.posture(name);
            definitions.set(name, {
                alias: name,
                definition,
                enabled: posture === "active",
                posture,
                provenance: { kind: "environment", source: settings.definitions.get(name)!.key },
            });
            exempt.set(name, structuredClone(definition));
        }
        if (identity.scope !== "service") {
            const pins = new Map<string, string>();
            const pinSources = new Map<string, string>();
            for (const item of await this.#readDeclaredMcpSkills(identity.workspaceId)) {
                if (definitions.has(item.alias)) continue;
                const def: SkillDefinition = { source: item.source };
                const posture = settings.posture(item.alias);
                definitions.set(item.alias, {
                    alias: item.alias,
                    origin: item.origin,
                    definition: def,
                    enabled: posture === "active",
                    posture,
                    provenance: item.provenance,
                    ...(item.sha256 === undefined ? {} : { context: { sha256: item.sha256 } }),
                });
                if (item.origin === "host") {
                    exempt.set(item.alias, structuredClone(def));
                }
                if (item.sha256 !== undefined) {
                    pins.set(item.alias, item.sha256);
                    pinSources.set(item.alias, item.source);
                }
            }
            this.#declaredPins.set(identity.workspaceId, pins);
            this.#declaredPinSources.set(identity.workspaceId, pinSources);
            this.#exemptDefinitions.set(identity.workspaceId, exempt);
        }
        return [...definitions.values()];
    }

    async #invokeMcpSkills(
        workspaceId: number,
        params: {
            readonly server: string;
            readonly skill?: string;
            readonly includeFiles?: boolean;
            readonly includeManifest?: boolean;
            readonly readPath?: string;
            readonly verify?: boolean;
        },
        source: string,
    ): Promise<Record<string, unknown>> {
        if (typeof this.#seam.invokeModuleAction !== "function") {
            throw actionError(
                "source-unreachable",
                502,
                `MCP server '${params.server}' is not available in this host.`,
                { source, server: params.server, retryable: false },
            );
        }
        try {
            const result = await this.#seam.invokeModuleAction(
                "workspace.mcp.skills",
                params,
                { scope: "workspace", workspaceId },
            );
            return isRecord(result) ? result : {};
        } catch (cause) {
            const problem = Problems.fromError(cause);
            if (problem !== null) {
                if (problem.type.endsWith("/skill-verification-failed")) {
                    throw actionError("skill-verification-failed", 502, problem.detail, {
                        source,
                        server: params.server,
                        ...(params.skill === undefined ? {} : { name: params.skill }),
                        retryable: false,
                    }, cause);
                }
                if (problem.type.endsWith("/server-not-connected")) {
                    throw actionError("source-missing", 404, problem.detail, {
                        source,
                        server: params.server,
                        retryable: false,
                    }, cause);
                }
                throw actionError("source-unreachable", problem.status >= 400 ? problem.status : 502, problem.detail, {
                    source,
                    server: params.server,
                    retryable: problem.retryable === true,
                }, cause);
            }
            throw actionError(
                "source-unreachable",
                502,
                `MCP server '${params.server}' could not be reached: ${messageOf(cause)}`,
                { source, server: params.server, retryable: true },
                cause,
            );
        }
    }

    async discover(query: FunctionalityDiscoverQuery, identity: FunctionalityIdentity): Promise<readonly FunctionalityCandidate[]> {
        const source = query.source!;
        const term = query.query?.trim().toLowerCase() ?? "";
        const filterByQuery = (items: readonly FunctionalityCandidate[]): readonly FunctionalityCandidate[] =>
            term.length === 0
                ? items
                : items.filter((c) =>
                    (c.alias?.toLowerCase().includes(term) ?? false)
                    || (c.summary?.toLowerCase().includes(term) ?? false));
        const paths = await this.#pathsFor(identity);
        const { egress } = await this.#assertWorkspaceSourcePolicy(source, paths, identity.scope);
        const located = await SkillSource.locate(source, paths);
        this.#assertConfinedLocalLocated(located, paths);
        if (located.kind === "mcp") {
            if (identity.scope === "service") {
                throw actionError("source-invalid", 400, "MCP skill sources require a workspace context.", {
                    source,
                    retryable: false,
                });
            }
            if (located.skillName !== undefined) {
                const res = await this.#invokeMcpSkills(identity.workspaceId, { server: located.server, skill: located.skillName }, source);
                if (res.found !== true || !isRecord(res.skill)) return [];
                const name = typeof res.skill.name === "string" ? res.skill.name : located.skillName;
                const description = typeof res.skill.description === "string" ? res.skill.description : "";
                const itemSource = `${located.server}:///skills/${name}`;
                return filterByQuery([{
                    alias: name,
                    summary: description,
                    definition: { source: itemSource } satisfies SkillDefinition,
                    provenance: { kind: "source", source: itemSource },
                }]);
            }
            const res = await this.#invokeMcpSkills(identity.workspaceId, { server: located.server }, source);
            const skills = Array.isArray(res.skills) ? res.skills : [];
            return filterByQuery(skills.filter(isRecord).map((skill): FunctionalityCandidate => {
                const name = typeof skill.name === "string" ? skill.name : "";
                const description = typeof skill.description === "string" ? skill.description : "";
                const itemSource = `${located.server}:///skills/${name}`;
                return {
                    alias: name,
                    summary: description,
                    definition: { source: itemSource } satisfies SkillDefinition,
                    provenance: { kind: "source", source: itemSource },
                };
            }));
        }
        const opened = await this.#source.open(located, egress);
        try {
            const confinement = paths.projectRootConfinement ?? "unrestricted";
            const candidates: FunctionalityCandidate[] = [];
            for (const skill of opened.skills) {
                if (
                    confinement === "confined"
                    && (located.kind === "folder" || located.kind === "skill-file")
                    && paths.projectRoot !== null
                    && !(await isWithinDirectory(paths.projectRoot, skill.dir))
                ) {
                    continue;
                }
                candidates.push({
                    alias: skill.name,
                    summary: skill.description,
                    definition: { source } satisfies SkillDefinition,
                    provenance: { kind: "source", source },
                });
            }
            return filterByQuery(candidates);
        } finally {
            await opened.close();
        }
    }

    async admit(
        input: unknown,
        identity: FunctionalityIdentity,
        caller: FunctionalityCaller = "action",
    ): Promise<FunctionalityDefinitionSource<SkillDefinition>> {
        const params = isRecord(input) ? input : {};
        const alias = typeof params.alias === "string" ? params.alias : "";
        if (alias.length === 0 || !SKILL_NAME.test(alias)) {
            throw actionError("definition-invalid", 400, "The Agent Skill definition is invalid.", {
                diagnostic: alias.length === 0
                    ? "Skill alias is required."
                    : `Skill alias '${alias}' must match ${SKILL_NAME}.`,
                retryable: false,
            });
        }
        const { alias: _alias, ...rest } = params;
        let definition: SkillDefinition;
        try {
            definition = structuredClone(Validator.assertSkillDefinition(structuredClone(rest)));
        } catch (cause) {
            const diag = cause instanceof Error ? cause.message.trim() : String(cause).trim();
            throw actionError("definition-invalid", 400, "The Agent Skill definition is invalid.", {
                ...(diag.length > 0 ? { diagnostic: diag } : {}),
                retryable: false,
            }, cause);
        }
        if (definition.commit !== undefined) {
            throw actionError("definition-invalid", 400, "The service records commit on skill admission; pass ref to select a branch or tag.", { alias, retryable: false });
        }
        if (definition.source === undefined) {
            throw actionError("source-required", 400, `Adding '${alias}' requires the source that provides it.`, {
                alias,
                recovery: caller === "operation"
                    ? `mcp({ server: "plurnk", tool: "skills", aside: "...", arguments: ${JSON.stringify({ alias, source: "<source>" })} })`
                    : "Supply a local skill directory, Git repository URL, archive URL, or mcp://<server>/<skill> source.",
                retryable: false,
            });
        }
        const paths = await this.#pathsFor(identity);
        const { egress } = await this.#assertWorkspaceSourcePolicy(definition.source, paths, identity.scope);
        const located = await SkillSource.locate(definition.source, paths);
        this.#assertConfinedLocalLocated(located, paths);
        if (located.kind === "mcp") {
            if (identity.scope === "service") {
                throw actionError("source-invalid", 400, "MCP skill sources require a workspace context.", {
                    alias,
                    source: definition.source,
                    retryable: false,
                });
            }
            if (definition.ref !== undefined) throw actionError("definition-invalid", 400, "A ref names a branch or tag of a git source.", { alias, retryable: false });
            if (located.skillName !== undefined && located.skillName !== alias) {
                throw actionError("alias-mismatch", 400, `MCP skill source '${definition.source}' names '${located.skillName}', not '${alias}'.`, {
                    alias, name: located.skillName, retryable: false,
                });
            }
            const res = await this.#invokeMcpSkills(
                identity.workspaceId,
                { server: located.server, skill: alias, verify: true },
                definition.source,
            );
            if (res.found !== true || !isRecord(res.skill) || typeof res.skill.commit !== "string") {
                throw actionError("skill-not-found", 404, `'${definition.source}' carries no Agent Skill named '${alias}'.`, {
                    name: alias, source: definition.source, retryable: false,
                });
            }
            return {
                alias,
                definition: {
                    ...definition,
                    source: `${located.server}:///skills/${alias}`,
                    commit: res.skill.commit,
                },
            };
        }
        if (located.kind !== "git") {
            if (definition.ref !== undefined) throw actionError("definition-invalid", 400, "A ref names a branch or tag of a git source.", { alias, retryable: false });
            return { alias, definition: { ...definition, source: located.location } };
        }
        return { alias, definition: { ...definition, commit: await this.#source.resolveCommit(located.location, definition.ref, egress) } };
    }

    async #fetchMcpSkillAsset(
        workspaceId: number,
        server: string,
        alias: string,
        relPath: string,
        source: string,
    ): Promise<
        | { readonly found: true; readonly base64: string; readonly mimeType?: string }
        | { readonly found: false }
    > {
        const res = await this.#invokeMcpSkills(
            workspaceId,
            { server, skill: alias, readPath: relPath, verify: true },
            source,
        );
        if (res.found !== true || res.resourceFound === false || !isRecord(res.file)) {
            return { found: false };
        }
        if (typeof res.file.base64 !== "string") {
            return { found: false };
        }
        return {
            found: true,
            base64: res.file.base64,
            ...(typeof res.file.mimeType === "string" && res.file.mimeType.length > 0
                ? { mimeType: res.file.mimeType }
                : {}),
        };
    }

    async #readSharedMeta(metaPath: string, expectedCommit: string | undefined): Promise<SharedMaterializedMeta | null> {
        if (!(await isFile(metaPath))) return null;
        try {
            const parsed: unknown = JSON.parse(await readFile(metaPath, "utf8"));
            if (!isRecord(parsed) || !Array.isArray(parsed.skills)) return null;
            const commit = typeof parsed.commit === "string" ? parsed.commit : null;
            if (expectedCommit !== undefined && commit !== expectedCommit) return null;
            const skills = parsed.skills.filter((s): s is string => typeof s === "string");
            const ambiguous: Record<string, number> = {};
            if (isRecord(parsed.ambiguous)) {
                for (const [k, v] of Object.entries(parsed.ambiguous)) {
                    if (typeof v === "number") ambiguous[k] = v;
                }
            }
            const invalid = Array.isArray(parsed.invalid)
                ? parsed.invalid.filter(
                    (item): item is { readonly name: string; readonly reason: string } =>
                        isRecord(item) && typeof item.name === "string" && typeof item.reason === "string",
                )
                : [];
            return { commit, skills, ambiguous, invalid };
        } catch {
            return null;
        }
    }

    async #loadSharedFetchedSource(
        alias: string,
        definition: SkillDefinition,
        located: Exclude<LocatedSource, { readonly kind: "mcp" | "folder" | "skill-file" }>,
        serviceBase: string,
        egress: GitEgressPolicy,
        signal: AbortSignal,
    ): Promise<SkillTree> {
        const key = createHash("sha256")
            .update(JSON.stringify({ kind: located.kind, location: located.location, ref: definition.ref ?? null }))
            .digest("hex");
        const sharedRoot = join(serviceBase, key);
        const metaPath = join(sharedRoot, "meta.json");
        const flightKey = `${sharedRoot}\0${definition.commit ?? ""}`;

        const raceWithAbort = async <T>(promise: Promise<T>): Promise<T> => {
            signal.throwIfAborted();
            return await new Promise<T>((resolvePromise, rejectPromise) => {
                const onAbort = () => rejectPromise(signal.reason);
                signal.addEventListener("abort", onAbort, { once: true });
                promise.then(
                    (val) => {
                        signal.removeEventListener("abort", onAbort);
                        resolvePromise(val);
                    },
                    (err) => {
                        signal.removeEventListener("abort", onAbort);
                        rejectPromise(err);
                    },
                );
            });
        };

        let meta = await this.#readSharedMeta(metaPath, definition.commit);
        if (meta === null) {
            let inflight = this.#sharedInFlight.get(flightKey);
            if (inflight === undefined) {
                inflight = (async (): Promise<SharedMaterializedMeta> => {
                    const rechecked = await this.#readSharedMeta(metaPath, definition.commit);
                    if (rechecked !== null) return rechecked;
                    await mkdir(serviceBase, { recursive: true });
                    const opened = await this.#source.open(located, {
                        ...egress,
                        ...(definition.ref === undefined ? {} : { ref: definition.ref }),
                        ...(definition.commit === undefined ? {} : { commit: definition.commit }),
                    });
                    await using cleanup = new AsyncDisposableStack();
                    cleanup.defer(() => opened.close());

                    const staging = await mkdtemp(join(serviceBase, ".plurnk-shared-"));
                    let retiredOld: string | null = null;
                    try {
                        const counts = new Map<string, number>();
                        for (const s of opened.skills) {
                            counts.set(s.name, (counts.get(s.name) ?? 0) + 1);
                        }
                        const uniqueSkills: string[] = [];
                        const ambiguous: Record<string, number> = {};
                        const skillsDir = join(staging, "skills");
                        await mkdir(skillsDir, { recursive: true });
                        for (const s of opened.skills) {
                            const count = counts.get(s.name) ?? 0;
                            if (count > 1) {
                                ambiguous[s.name] = count;
                                continue;
                            }
                            await SkillSource.install(s, skillsDir);
                            uniqueSkills.push(s.name);
                        }
                        const invalid = opened.invalid.map((item) => ({
                            name: basename(item.dir),
                            reason: item.reason,
                        }));
                        const nextMeta: SharedMaterializedMeta = {
                            commit: opened.commit ?? definition.commit ?? null,
                            skills: uniqueSkills,
                            ambiguous,
                            invalid,
                        };
                        await writeFile(join(staging, "meta.json"), JSON.stringify(nextMeta), "utf8");
                        if (await isFile(metaPath)) {
                            const raced = await this.#readSharedMeta(metaPath, definition.commit);
                            if (raced !== null) return raced;
                            retiredOld = `${sharedRoot}.old-${process.pid}-${Date.now()}`;
                            await rename(sharedRoot, retiredOld).catch(() => { retiredOld = null; });
                        }
                        try {
                            await rename(staging, sharedRoot);
                        } catch (cause) {
                            const raced = await this.#readSharedMeta(metaPath, definition.commit);
                            if (raced !== null) return raced;
                            throw cause;
                        }
                        return nextMeta;
                    } finally {
                        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
                        if (retiredOld !== null) {
                            await rm(retiredOld, { recursive: true, force: true }).catch(() => undefined);
                        }
                    }
                })();
                this.#sharedInFlight.set(flightKey, inflight);
                void inflight.finally(() => {
                    if (this.#sharedInFlight.get(flightKey) === inflight) {
                        this.#sharedInFlight.delete(flightKey);
                    }
                }).catch(() => undefined);
            }
            meta = await raceWithAbort(inflight);
        }

        const ambCount = meta.ambiguous[alias];
        if (ambCount !== undefined && ambCount > 1) {
            throw actionError("skill-ambiguous", 409, `'${definition.source}' carries ${ambCount} skills named '${alias}'.`, {
                name: alias,
                source: definition.source,
                retryable: false,
            });
        }
        if (!meta.skills.includes(alias)) {
            const broken = meta.invalid.find((item) => item.name === alias);
            if (broken !== undefined) {
                throw actionError("skill-invalid", 422, `Agent Skill '${alias}' in '${definition.source}' is not a valid standard skill: ${broken.reason}`, {
                    name: alias,
                    source: definition.source,
                    retryable: false,
                });
            }
            throw actionError("skill-not-found", 404, `'${definition.source}' carries no Agent Skill named '${alias}'.`, {
                name: alias,
                source: definition.source,
                retryable: false,
            });
        }
        return await this.#loadDirectory(alias, join(sharedRoot, "skills", alias));
    }

    // {§skills-sources} — complete source identity owns a reusable materialization (shared across workspaces
    // under serviceStateDirectory for host/service Git and archive definitions; per-workspace otherwise).
    async #loadSource(
        alias: string,
        definition: SkillDefinition,
        workspaceId: number,
        paths: WorkspacePaths,
        signal: AbortSignal,
        exempt: boolean,
        origin?: FunctionalityOrigin,
    ): Promise<SkillTree> {
        signal.throwIfAborted();
        let egress: GitEgressPolicy = {};
        if (!exempt) {
            egress = (
                await this.#assertWorkspaceSourcePolicy(
                    definition.source!,
                    paths,
                    origin === "service" ? "service" : "workspace",
                )
            ).egress;
        }
        const stateBase = await this.#seam.workspaceStateDirectory(workspaceId, SKILLS_OWNER);
        const cacheRootFor = (commit: string | null): string =>
            join(
                stateBase,
                createHash("sha256")
                    .update(JSON.stringify([alias, definition.source, definition.ref ?? null, commit]))
                    .digest("hex"),
            );
        const mcp = SkillSource.mcp(definition.source!);
        if (mcp !== null) {
            const pinSource = this.#declaredPinSources.get(workspaceId)?.get(alias);
            const expectedSha256 =
                definition.commit === undefined && (pinSource === undefined || pinSource === definition.source)
                    ? this.#declaredPins.get(workspaceId)?.get(alias)
                    : undefined;
            const knownCommit = definition.commit ?? expectedSha256;
            const loadLazyOrLegacyDir = async (root: string): Promise<SkillTree> => {
                const cachedDir = join(root, alias);
                const manifestPath = join(root, "manifest.json");
                if (await isFile(manifestPath)) {
                    return await LazyMcpSkillTree.load({
                        alias,
                        directory: cachedDir,
                        manifestPath,
                        fetchAsset: (relPath) =>
                            this.#fetchMcpSkillAsset(workspaceId, mcp.server, alias, relPath, definition.source!),
                    });
                }
                return await this.#loadDirectory(alias, cachedDir);
            };
            let root: string;
            let resolvedCommit: string;
            let skillRecord: Record<string, unknown>;
            if (knownCommit !== undefined) {
                root = cacheRootFor(knownCommit);
                const cached = join(root, alias);
                const hasCached = await isFile(join(cached, "SKILL.md"));
                const res = await this.#invokeMcpSkills(
                    workspaceId,
                    {
                        server: mcp.server,
                        skill: alias,
                        ...(hasCached ? {} : { includeManifest: true }),
                        verify: true,
                    },
                    definition.source!,
                );
                signal.throwIfAborted();
                if (res.found !== true || !isRecord(res.skill) || typeof res.skill.commit !== "string") {
                    throw actionError("skill-not-found", 404, `'${definition.source}' carries no Agent Skill named '${alias}'.`, {
                        name: alias, source: definition.source, retryable: false,
                    });
                }
                if (expectedSha256 !== undefined && res.skill.commit !== expectedSha256) {
                    const actual = res.skill.commit;
                    throw actionError(
                        "skill-verification-failed",
                        502,
                        `Skill '${alias}' from MCP server '${mcp.server}' digest '${actual}' did not match pinned sha256 '${expectedSha256}'.`,
                        {
                            source: definition.source!,
                            server: mcp.server,
                            name: alias,
                            expectedSha256,
                            actualSha256: actual,
                            retryable: false,
                        },
                    );
                }
                if (definition.commit !== undefined && res.skill.commit !== definition.commit) {
                    throw actionError("source-moved", 409, `'${definition.source}' now names ${res.skill.commit}; this skill was added at ${definition.commit}.`, {
                        source: definition.source,
                        commit: definition.commit,
                        current: res.skill.commit,
                        recovery: "Pass the complete source definition to `skills` to take the current commit.",
                        retryable: false,
                    });
                }
                if (hasCached) return await loadLazyOrLegacyDir(root);
                resolvedCommit = res.skill.commit;
                skillRecord = res.skill;
            } else {
                const res = await this.#invokeMcpSkills(
                    workspaceId,
                    { server: mcp.server, skill: alias, includeManifest: true, verify: true },
                    definition.source!,
                );
                signal.throwIfAborted();
                if (res.found !== true || !isRecord(res.skill) || typeof res.skill.commit !== "string") {
                    throw actionError("skill-not-found", 404, `'${definition.source}' carries no Agent Skill named '${alias}'.`, {
                        name: alias, source: definition.source, retryable: false,
                    });
                }
                resolvedCommit = res.skill.commit;
                root = cacheRootFor(resolvedCommit);
                const cached = join(root, alias);
                if (await isFile(join(cached, "SKILL.md"))) return await loadLazyOrLegacyDir(root);
                skillRecord = res.skill;
            }
            if (typeof skillRecord.skillMdBase64 === "string") {
                try {
                    await LazyMcpSkillTree.installManifest({
                        alias,
                        source: definition.source!,
                        root,
                        commit: resolvedCommit,
                        dynamic: skillRecord.dynamic === true,
                        skillMdBase64: skillRecord.skillMdBase64,
                        resources: LazyMcpSkillTree.parseManifestEntries(skillRecord.resources),
                        signal,
                    });
                } catch (cause) {
                    if (cause instanceof SkillsActionError) throw cause;
                    throw actionError("install-failed", 500, `Agent Skill '${alias}' could not be placed under ${root}: ${messageOf(cause)}`, {
                        name: alias, retryable: false,
                    }, cause);
                }
                return await LazyMcpSkillTree.load({
                    alias,
                    directory: join(root, alias),
                    manifestPath: join(root, "manifest.json"),
                    fetchAsset: (relPath) =>
                        this.#fetchMcpSkillAsset(workspaceId, mcp.server, alias, relPath, definition.source!),
                });
            }
            let rawFiles = Array.isArray(skillRecord.files) ? skillRecord.files : undefined;
            if (rawFiles === undefined) {
                const legacyRes = await this.#invokeMcpSkills(
                    workspaceId,
                    { server: mcp.server, skill: alias, includeFiles: true, verify: true },
                    definition.source!,
                );
                signal.throwIfAborted();
                if (legacyRes.found !== true || !isRecord(legacyRes.skill) || typeof legacyRes.skill.commit !== "string") {
                    throw actionError("skill-not-found", 404, `'${definition.source}' carries no Agent Skill named '${alias}'.`, {
                        name: alias, source: definition.source, retryable: false,
                    });
                }
                resolvedCommit = legacyRes.skill.commit;
                root = cacheRootFor(resolvedCommit);
                const racedCached = join(root, alias);
                if (await isFile(join(racedCached, "SKILL.md"))) return await loadLazyOrLegacyDir(root);
                rawFiles = Array.isArray(legacyRes.skill.files) ? legacyRes.skill.files : [];
            }
            const files = rawFiles.filter((f): f is { readonly path: string; readonly base64: string } =>
                isRecord(f) && typeof f.path === "string" && typeof f.base64 === "string"
            );
            const opened = await SkillSource.openMcpFiles(alias, files, resolvedCommit, signal);
            await using cleanup = new AsyncDisposableStack();
            cleanup.defer(() => opened.close());
            signal.throwIfAborted();
            const match = opened.skills.find(({ name }) => name === alias);
            if (match === undefined) {
                const broken = opened.invalid[0];
                if (broken !== undefined) {
                    throw actionError("skill-invalid", 422, `Agent Skill '${alias}' in '${definition.source}' is not a valid standard skill: ${broken.reason}`, {
                        name: alias, source: definition.source, retryable: false,
                    });
                }
                throw actionError("skill-not-found", 404, `'${definition.source}' carries no Agent Skill named '${alias}'.`, {
                    name: alias, source: definition.source, retryable: false,
                });
            }
            let dir: string;
            try {
                dir = await SkillSource.install(match, root);
            } catch (cause) {
                if (cause instanceof SkillsActionError) throw cause;
                throw actionError("install-failed", 500, `Agent Skill '${alias}' could not be placed under ${root}: ${messageOf(cause)}`, {
                    name: alias, retryable: false,
                }, cause);
            }
            return await this.#loadDirectory(alias, dir);
        }
        const isSharedTier = origin === "host" || origin === "service" || (origin === undefined && exempt);
        if (isSharedTier && typeof this.#seam.serviceStateDirectory === "function") {
            const serviceBase = await this.#seam.serviceStateDirectory(SKILLS_OWNER);
            const candidate = SkillSource.fetchedCandidate(definition.source!, paths);
            if (candidate !== null) {
                const candidateKey = createHash("sha256")
                    .update(JSON.stringify({ kind: candidate.kind, location: candidate.location, ref: definition.ref ?? null }))
                    .digest("hex");
                const retainedMeta = await this.#readSharedMeta(join(serviceBase, candidateKey, "meta.json"), definition.commit);
                if (retainedMeta !== null) {
                    return await this.#loadSharedFetchedSource(alias, definition, candidate, serviceBase, egress, signal);
                }
            }
            const located = await SkillSource.locate(definition.source!, paths);
            if (!exempt) this.#assertConfinedLocalLocated(located, paths);
            if (located.kind === "git" || located.kind === "archive") {
                return await this.#loadSharedFetchedSource(alias, definition, located, serviceBase, egress, signal);
            }
        }
        const root = cacheRootFor(definition.commit ?? null);
        const cached = join(root, alias);
        const hasCached = await isFile(join(cached, "SKILL.md"));
        if (hasCached) return this.#loadDirectory(alias, cached);
        const located = await SkillSource.locate(definition.source!, paths);
        if (!exempt) this.#assertConfinedLocalLocated(located, paths);
        const opened = await this.#source.open(located, {
            signal,
            ...egress,
            ...(definition.ref === undefined ? {} : { ref: definition.ref }),
            ...(definition.commit === undefined ? {} : { commit: definition.commit }),
        });
        // {§functionality-adapter} Disposal preserves both cancellation and a cleanup failure.
        await using cleanup = new AsyncDisposableStack();
        cleanup.defer(() => opened.close());
        signal.throwIfAborted();
        const matches = opened.skills.filter(({ name }) => name === alias);
        if (matches.length > 1) {
            throw actionError("skill-ambiguous", 409, `'${definition.source}' carries ${matches.length} skills named '${alias}'.`, {
                name: alias, source: definition.source, retryable: false,
            });
        }
        const match = matches[0];
        if (match === undefined) {
            const broken = opened.invalid.find(({ dir }) => dir.endsWith(`/${alias}`));
            if (broken !== undefined) {
                throw actionError("skill-invalid", 422, `Agent Skill '${alias}' in '${definition.source}' is not a valid standard skill: ${broken.reason}`, {
                    name: alias, source: definition.source, retryable: false,
                });
            }
            throw actionError("skill-not-found", 404, `'${definition.source}' carries no Agent Skill named '${alias}'.`, {
                name: alias, source: definition.source, retryable: false,
            });
        }
        if (located.kind === "folder" || located.kind === "skill-file") {
            if (
                !exempt
                && (paths.projectRootConfinement ?? "unrestricted") === "confined"
                && paths.projectRoot !== null
                && !(await isWithinDirectory(paths.projectRoot, match.dir))
            ) {
                throw actionError(
                    "skill-source-forbidden",
                    403,
                    "Local skill source is outside the workspace project root.",
                    { kind: "local", retryable: false },
                );
            }
            await SkillSource.assertInward(match.dir);
            return await this.#loadDirectory(alias, match.dir);
        }
        let dir: string;
        try {
            dir = await SkillSource.install(match, root);
        } catch (cause) {
            if (cause instanceof SkillsActionError) throw cause;
            throw actionError("install-failed", 500, `Agent Skill '${alias}' could not be placed under ${root}: ${messageOf(cause)}`, {
                name: alias, retryable: false,
            }, cause);
        }
        return await this.#loadDirectory(alias, dir);
    }

    async #loadDirectory(alias: string, dir: string): Promise<SkillDirectory> {
        try {
            return await SkillDirectory.load(dir);
        } catch (cause) {
            throw actionError("skill-invalid", 422, `Agent Skill '${alias}' is not a valid standard skill: ${messageOf(cause)}`, { name: alias, path: join(dir, "SKILL.md"), retryable: false }, cause);
        }
    }

    async prepare(preparation: FunctionalityPreparation<SkillDefinition, Snapshot>): Promise<FunctionalityPrepared<never, Snapshot>> {
        preparation.signal.throwIfAborted();
        const paths = await this.#seam.workspacePaths(preparation.workspaceId);
        const { definitions, exemptAliases, carried, outcomes } = prepareFunctionalityDefinitions(
            preparation,
            this.#isExemptEntry.bind(this),
        );
        // Read before the skills it describes, so content changed while they load is seen as changed.
        const signature = await this.#signature(preparation.workspaceId, paths, definitions, exemptAliases);
        preparation.signal.throwIfAborted();
        const provided = await this.#seam.readProvidedSkills();
        preparation.signal.throwIfAborted();
        const { previous } = preparation;
        const trees = new Map<string, SkillTree>();
        for (const [alias, definition] of definitions) {
            preparation.signal.throwIfAborted();
            preparation.progress([alias]);
            try {
                const entryOrigin = preparation.enabled.get(alias)?.origin;
                const tree = definition.source === undefined ? provided.get(alias)
                    : await this.#loadSource(
                        alias,
                        definition,
                        preparation.workspaceId,
                        paths,
                        preparation.signal,
                        exemptAliases.has(alias),
                        entryOrigin,
                    );
                if (tree === undefined) throw actionError("skill-missing", 404, `Agent Skill '${alias}' is not provided by this service.`, { name: alias, retryable: false });
                trees.set(new URL(`skill://${alias}/`).hostname, tree);
                outcomes.set(alias, { state: "active", detail: {
                    ...("directory" in tree && typeof tree.directory === "string" ? { path: tree.directory } : {}),
                    description: tree.document.description,
                } });
            } catch (cause) {
                if (!(cause instanceof SkillsActionError)) throw cause;
                const fresh = !carried.has(alias) || !isDeepStrictEqual(previous?.definitions.get(alias), definition) || preparation.force === alias;
                if (preparation.failure === "reject" && fresh) throw cause;
                if (fresh) console.error(`Agent Skill '${alias}' unavailable: ${cause.problem.detail}`);
                outcomes.set(alias, { state: "unavailable", problem: structuredClone(cause.problem) });
            }
        }
        const snapshot: Snapshot = {
            signature,
            trees,
            definitions,
            exemptAliases,
            unavailable: unavailableFunctionalityAliases(outcomes),
        };
        const { workspaceId } = preparation;
        return {
            documents: [],
            outcomes,
            snapshot,
            publish: () => {
                const before = this.#snapshots.get(workspaceId);
                this.#snapshots.set(workspaceId, snapshot);
                return () => { if (before === undefined) this.#snapshots.delete(workspaceId); else this.#snapshots.set(workspaceId, before); };
            },
            commit: async () => {},
            abort: async () => {},
        };
    }

    async teardown(_snapshot: Snapshot, identity: WorkspaceCapabilityIdentity): Promise<void> {
        this.#snapshots.delete(identity.workspaceId);
        this.#exemptDefinitions.delete(identity.workspaceId);
        this.#declaredPins.delete(identity.workspaceId);
        this.#declaredPinSources.delete(identity.workspaceId);
    }
}
