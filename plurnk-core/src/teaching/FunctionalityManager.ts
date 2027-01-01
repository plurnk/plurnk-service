// {§functionality-model-projection} — the model-facing `plurnk` runtime
// executor: one in-process tool server whose tools are the workspace
// Functionality families (`env`, `mcp`, `skills`, `personas`, `schedule`,
// `members`) plus `question` ({§question-tool}), published at
// `mcp:///plurnk.md` and `mcp:///plurnk/<tool>.json`.
import { BaseExecutor } from "@plurnk/plurnk-execs";
import type {
    ChannelDecl,
    Effect,
    ExecArgs,
    ExecResult,
    RuntimeAvailability,
    RuntimeDecl,
    RuntimeRegisteredTool,
    RuntimeToolRegistry,
} from "@plurnk/plurnk-execs";
import type { FunctionalityDiscovery } from "@plurnk/plurnk-modules";
import { OutputScheme, type SchemeManifest } from "@plurnk/plurnk-schemes";
import { Problems, isRecord, type JsonSchema } from "@plurnk/plurnk-contracts";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import ErrorDetail from "../sql/ErrorDetail.ts";
import type ExecutorRegistry from "../schemes/ExecutorRegistry.ts";
import type { RuntimeRegistryRegistration } from "../schemes/ExecutorRegistry.ts";
import Results, { OperationFailureError } from "../sql/results.ts";
import ToolResources, { type ToolResource } from "./ToolResources.ts";
import { coreOperationTools } from "./CoreOperationTools.ts";
import QuestionTool, { questionRegisteredTool } from "./QuestionTool.ts";
import StorageTool, { storageActionEffect, storageRegisteredTool, type StorageToolPort } from "./StorageTool.ts";
import type Functionality from "../server/Functionality.ts";
import type { FunctionalityConfigurationFailure } from "../server/Functionality.ts";

const CHANNEL = "results";
export const FUNCTIONALITY_VERBS = Object.freeze(["list", "discover", "add", "replace", "enable", "disable", "remove"] as const);
export type FunctionalityVerb = (typeof FUNCTIONALITY_VERBS)[number];
const READ_VERBS: ReadonlySet<FunctionalityVerb> = new Set(["list", "discover"]);
const LIST_FILTER_KEYS: ReadonlySet<string> = new Set(["query", "state", "origin", "offset", "limit"]);

// {§functionality-replacement} The family's verbs are exactly those with an input schema.
type FunctionalityTeaching = {
    readonly summary?: string;
    readonly traits?: readonly string[];
    readonly inputSchemas: Readonly<Partial<Record<FunctionalityVerb, JsonSchema>>>;
    readonly example?: object;
    readonly discovery?: FunctionalityDiscovery;
    readonly documentBody?: string;
    readonly configurationFailure?: FunctionalityConfigurationFailure | null;
};

export interface FunctionalityFamilyEntry extends FunctionalityTeaching {
    readonly family: string;
}

export type FunctionalityManagerOptions =
    | {
        readonly coordinator: Functionality;
        readonly workspaceId?: number;
        readonly sessionId?: number;
        readonly writer?: "model" | "client" | "_plurnk";
        readonly includeQuestion?: boolean | ((workspaceId?: number) => boolean);
        readonly storagePort?: StorageToolPort;
        readonly entries: readonly FunctionalityFamilyEntry[] | ((workspaceId?: number) => readonly FunctionalityFamilyEntry[]);
    }
    | {
        readonly coordinator: Functionality;
        readonly workspaceId?: number;
        readonly sessionId?: number;
        readonly writer?: "model" | "client" | "_plurnk";
        readonly includeQuestion?: boolean | ((workspaceId?: number) => boolean);
        readonly storagePort?: StorageToolPort;
        readonly entry: FunctionalityFamilyEntry | ((workspaceId?: number) => FunctionalityFamilyEntry);
    }
    | ({
        readonly coordinator: Functionality;
        readonly workspaceId?: number;
        readonly sessionId?: number;
        readonly writer?: "model" | "client" | "_plurnk";
        readonly includeQuestion?: boolean | ((workspaceId?: number) => boolean);
        readonly storagePort?: StorageToolPort;
    } & FunctionalityFamilyEntry);

const stripLeadingHeading = (markdown: string): string =>
    markdown.trim().replace(/^# [^\n]*\n+/u, "").trim();

const describeValueKind = (value: unknown): string => {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    if (typeof value === "boolean") return String(value);
    return typeof value;
};

export const plurnkRuntimeDecl: RuntimeDecl & { readonly glyph: string } = {
    name: "plurnk",
    glyph: "🐹",
    summary: {
        from: "tools",
        description: "Core operations, code execution, workspace configuration, and user questions.",
    },
    resourcesPath: "/tools",
    invocation: {
        body: { role: "JSON arguments", required: false, mimetype: "application/json" },
        target: { role: "Plurnk tool", required: true, kind: "literal" },
        example: { target: "members", body: "{}" },
    },
    details: "",
};

export default class FunctionalityManager extends BaseExecutor {
    readonly #coordinator: Functionality;
    readonly #workspaceId: number;
    readonly #sessionId: number | undefined;
    readonly #writer: "model" | "client" | "_plurnk" | undefined;
    readonly #entriesSource: readonly FunctionalityFamilyEntry[] | ((workspaceId?: number) => readonly FunctionalityFamilyEntry[]);
    readonly #includeQuestionSource: boolean | ((workspaceId?: number) => boolean);
    readonly #question: QuestionTool;
    readonly #storagePort: StorageToolPort | undefined;

    constructor(args: FunctionalityManagerOptions) {
        super({ runtime: plurnkRuntimeDecl.name, glyph: plurnkRuntimeDecl.glyph });
        this.#coordinator = args.coordinator;
        this.#workspaceId = args.workspaceId ?? 1;
        this.#sessionId = args.sessionId;
        this.#writer = args.writer;
        this.#question = new QuestionTool({ runtime: plurnkRuntimeDecl.name, glyph: plurnkRuntimeDecl.glyph });
        this.#storagePort = args.storagePort;
        if ("entries" in args) {
            this.#entriesSource = args.entries;
            this.#includeQuestionSource = args.includeQuestion ?? true;
        } else if ("entry" in args) {
            const entrySource = args.entry;
            this.#entriesSource = typeof entrySource === "function"
                ? (workspaceId) => [entrySource(workspaceId)]
                : [entrySource];
            this.#includeQuestionSource = args.includeQuestion ?? false;
        } else {
            this.#entriesSource = [args];
            this.#includeQuestionSource = args.includeQuestion ?? false;
        }
    }

    static runtimeRegistrations(
        coordinator: Functionality,
        options: { readonly includeQuestion?: boolean; readonly storagePort?: StorageToolPort } = {},
    ): RuntimeRegistryRegistration[] {
        return [{
            tag: plurnkRuntimeDecl.name,
            entry: {
                executor: new FunctionalityManager({
                    coordinator,
                    entries: (workspaceId) => coordinator.familyEntries(workspaceId),
                    includeQuestion: options.includeQuestion ?? true,
                    ...(options.storagePort === undefined ? {} : { storagePort: options.storagePort }),
                }),
                namespaceOwner: { kind: "module", name: "core" },
                glyph: plurnkRuntimeDecl.glyph,
                summary: plurnkRuntimeDecl.summary,
                invocation: plurnkRuntimeDecl.invocation,
                details: plurnkRuntimeDecl.details ?? "",
                ...(plurnkRuntimeDecl.resourcesPath === undefined ? {} : { resourcesPath: plurnkRuntimeDecl.resourcesPath }),
                available: true,
                detail: "in-process",
            },
        }];
    }

    static catalogTools(
        executors: ExecutorRegistry | undefined,
        workspaceId?: number,
    ): readonly RuntimeRegisteredTool[] {
        const coreTools = coreOperationTools(executors, workspaceId);
        const plurnkRegistry = executors?.availableRuntimes(workspaceId).includes(plurnkRuntimeDecl.name) === true
            ? executors.toolRegistry(plurnkRuntimeDecl.name, workspaceId)
            : null;
        const runtimeTools = plurnkRegistry === null ? [] : plurnkRegistry.tools;
        return [...coreTools, ...runtimeTools];
    }

    static renderPlurnkResources(
        executors: ExecutorRegistry | undefined,
        workspaceId?: number,
    ): readonly ToolResource[] {
        const tools = FunctionalityManager.catalogTools(executors, workspaceId);
        if (tools.length === 0) return [];
        const entry = executors?.availableRuntimes(workspaceId).includes(plurnkRuntimeDecl.name) === true
            ? executors.entry(plurnkRuntimeDecl.name, workspaceId)
            : undefined;
        const resourcesPath = entry?.resourcesPath ?? plurnkRuntimeDecl.resourcesPath;
        const rawSummary = entry?.summary ?? plurnkRuntimeDecl.summary;
        const hasQuestion = tools.some(({ target }) => target === "question");
        const summary = !hasQuestion
            ? typeof rawSummary === "string"
                ? rawSummary.replace(", workspace configuration, and user questions.", ", and workspace configuration.")
                : {
                    ...rawSummary,
                    description: "Core operations, code execution, and workspace configuration.",
                }
            : rawSummary;
        return ToolResources.render({
            runtime: plurnkRuntimeDecl.name,
            summary,
            invocation: entry?.invocation ?? {
                body: { role: "JSON arguments", required: false, mimetype: "application/json" },
                target: { role: "Plurnk tool", required: true, kind: "literal" },
                example: { target: tools[0].target },
            },
            details: entry?.details ?? plurnkRuntimeDecl.details ?? "",
            registry: { tools },
            ...(resourcesPath === undefined ? {} : { resourcesPath }),
        });
    }

    // {§functionality-model-projection} — the published manager closes over the coordinator; Core binds
    // the invoking workspace and Session at the operation ({§functionality-coordinator}), so a session-scoped family's
    // operations act for that Session. A bound instance is per operation, never retained on the published one.
    forSession(sessionId: number): FunctionalityManager {
        return this.forContext(this.#workspaceId, sessionId);
    }

    forContext(workspaceId: number, sessionId: number, writer?: "model" | "client" | "_plurnk"): FunctionalityManager {
        return new FunctionalityManager({
            coordinator: this.#coordinator,
            workspaceId,
            sessionId,
            ...(writer === undefined ? {} : { writer }),
            entries: this.#entriesSource,
            includeQuestion: this.#includeQuestionSource,
            ...(this.#storagePort === undefined ? {} : { storagePort: this.#storagePort }),
        });
    }

    get channels(): Readonly<Record<string, ChannelDecl>> {
        return { [CHANNEL]: { mimetype: "application/json" } };
    }

    override get publishedChannel(): string {
        return CHANNEL;
    }

    override get manifest(): SchemeManifest {
        return {
            ...OutputScheme.manifestFromRuntime({
                name: this.runtime,
                glyph: this.glyph,
                channels: {
                    readable: "text/markdown",
                    [CHANNEL]: "application/json",
                },
                defaultChannel: "body",
                traits: this.traits,
            }),
            writableBy: ["_plurnk"],
            folderScopes: true,
            textEditScopes: true,
        };
    }

    override async probe(): Promise<RuntimeAvailability> {
        return { available: true, detail: "workspace Functionality manager" };
    }

    // {§functionality-model-projection} — `list`, `discover`, and `question` are `read`;
    // lifecycle mutations (`add`, `replace`, `enable`, `disable`, `remove`) are `host`.
    override effect(target: string | null): Effect {
        return this.effectForInvocation(target, "", this.#workspaceId);
    }

    effectForInvocation(target: string | null, body = "", workspaceId?: number): Effect {
        if (target === "question" && this.#includeQuestion(workspaceId)) {
            return "read";
        }
        if (target === "storage" && this.#storagePort !== undefined) {
            return storageActionEffect(body);
        }
        const entry = this.#resolveEntry(target, workspaceId);
        if (entry === undefined) return "host";
        const verbs = FunctionalityManager.#verbsFor(entry);
        const trimmed = body.trim();
        if (trimmed.length === 0) {
            return verbs.includes("list") ? "read" : "host";
        }
        try {
            const parsed: unknown = JSON.parse(trimmed);
            if (!isRecord(parsed)) return "host";
            const normalized = FunctionalityManager.#normalizeNonListScope(
                entry,
                FunctionalityManager.#normalizeFamilyInput(entry, parsed),
            );
            if (FunctionalityManager.#isScheduleTrigger(entry, normalized) || FunctionalityManager.#isScheduleStatus(entry, normalized)) {
                return "host";
            }
            if (FunctionalityManager.#isSingleAliasInspect(entry, normalized) && verbs.includes("list")) {
                return "read";
            }
            const { verb } = FunctionalityManager.#resolveInvocation(entry, verbs, parsed);
            return READ_VERBS.has(verb) && verbs.includes(verb) ? "read" : "host";
        } catch {
            return "host";
        }
    }

    #entries(workspaceId?: number): readonly FunctionalityFamilyEntry[] {
        const targetWorkspace = workspaceId ?? this.#workspaceId;
        return typeof this.#entriesSource === "function"
            ? this.#entriesSource(targetWorkspace)
            : this.#entriesSource;
    }

    #includeQuestion(workspaceId?: number): boolean {
        const targetWorkspace = workspaceId ?? this.#workspaceId;
        return typeof this.#includeQuestionSource === "function"
            ? this.#includeQuestionSource(targetWorkspace)
            : this.#includeQuestionSource;
    }

    #resolveEntry(target: string | null, workspaceId?: number): FunctionalityFamilyEntry | undefined {
        const entries = this.#entries(workspaceId);
        if (target === null || target.length === 0) {
            return entries.length === 1 && !this.#includeQuestion(workspaceId) && this.#storagePort === undefined ? entries[0] : undefined;
        }
        return entries.find((candidate) => candidate.family === target);
    }

    static #verbsFor(entry: FunctionalityFamilyEntry): FunctionalityVerb[] {
        return FUNCTIONALITY_VERBS.filter((verb) => entry.inputSchemas[verb] !== undefined);
    }

    static familySummary(entry: FunctionalityFamilyEntry): string {
        const base = entry.summary ?? `Manage ${entry.family} definitions.`;
        return entry.configurationFailure !== null && entry.configurationFailure !== undefined
            ? `${base.replace(/\.$/u, "")} — configuration unavailable; inspect with {}`
            : base;
    }

    static #mergeProperty(properties: Record<string, JsonSchema>, key: string, prop: JsonSchema): void {
        if (typeof prop.const === "string") {
            const existing = properties[key];
            if (isRecord(existing) && Array.isArray(existing.enum)) {
                if (!existing.enum.includes(prop.const)) {
                    properties[key] = { ...existing, enum: [...existing.enum, prop.const] };
                }
                return;
            }
            const { const: constValue, ...rest } = prop;
            properties[key] = {
                ...rest,
                type: "string",
                enum: [constValue],
            };
            return;
        }
        if (!Object.hasOwn(properties, key)) {
            properties[key] = prop;
        }
    }

    static #collectSchemaProperties(
        schema: JsonSchema | undefined,
        properties: Record<string, JsonSchema>,
        defs: Record<string, JsonSchema>,
        patternProperties?: Record<string, JsonSchema>,
    ): void {
        if (!isRecord(schema)) return;
        if (isRecord(schema.$defs)) {
            for (const [defKey, defSchema] of Object.entries(schema.$defs)) {
                if (isRecord(defSchema) && !Object.hasOwn(defs, defKey)) {
                    defs[defKey] = defSchema;
                }
            }
        }
        if (patternProperties !== undefined && isRecord(schema.patternProperties)) {
            for (const [pattern, patternSchema] of Object.entries(schema.patternProperties)) {
                if (isRecord(patternSchema) && !Object.hasOwn(patternProperties, pattern)) {
                    patternProperties[pattern] = patternSchema;
                }
            }
        }
        if (isRecord(schema.properties)) {
            for (const [key, prop] of Object.entries(schema.properties)) {
                if (isRecord(prop) && prop.readOnly !== true) {
                    FunctionalityManager.#mergeProperty(properties, key, prop);
                }
            }
        }
        for (const keyword of ["oneOf", "anyOf"] as const) {
            const branches = schema[keyword];
            if (Array.isArray(branches)) {
                for (const branch of branches) {
                    if (isRecord(branch)) {
                        FunctionalityManager.#collectSchemaProperties(branch, properties, defs, patternProperties);
                    }
                }
            }
        }
    }

    static #familyInputSchema(entry: FunctionalityFamilyEntry, verbs: readonly FunctionalityVerb[]): JsonSchema {
        const rawProperties: Record<string, JsonSchema> = {};
        const defs: Record<string, JsonSchema> = {};
        const patternProperties: Record<string, JsonSchema> = {};
        for (const verb of ["add", "replace", "enable", "disable", "remove"] as const) {
            if (verbs.includes(verb)) {
                FunctionalityManager.#collectSchemaProperties(entry.inputSchemas[verb], rawProperties, defs, patternProperties);
            }
        }
        const properties: Record<string, JsonSchema> = {};
        if (entry.family === "members") {
            properties.path = {
                oneOf: [
                    { type: "string", minLength: 1 },
                    { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
                ],
                description: "A file path, directory (including sibling/nested Git repositories like ../repo, resolved via git ls-files), shell-path glob, or array of globs relative to the project root (leading ! excludes; optional git:<dir>/**).",
            };
            for (const [key, prop] of Object.entries(rawProperties)) {
                if (key === "files" || key === "file" || key === "scope") continue;
                properties[key] = prop;
            }
        } else {
            if (rawProperties.alias !== undefined) {
                properties.alias = rawProperties.alias;
            }
            for (const [key, prop] of Object.entries(rawProperties)) {
                if (key === "alias" || key === "scope") continue;
                properties[key] = prop;
            }
        }
        if (verbs.includes("enable") || verbs.includes("disable")) {
            properties.enabled = {
                type: "boolean",
                description: entry.family === "members"
                    ? "Enable (true) or disable (false) the path rule ({ path, enabled })."
                    : "Pass with alias alone ({ alias, enabled }) to enable (true) or disable (false) an existing definition in place without overriding its source.",
            };
        }
        if (verbs.includes("remove")) {
            properties.remove = {
                type: "boolean",
                description: entry.family === "members"
                    ? "Set true with path ({ path, remove: true }) to remove the workspace rule."
                    : "Set true with alias alone ({ alias, remove: true }) to remove a workspace override and restore inheritance.",
            };
        }
        if (entry.family === "schedule") {
            properties.trigger = {
                type: "boolean",
                const: true,
                description: "Set true with alias to trigger an existing schedule immediately.",
            };
            properties.status = {
                type: "string",
                enum: ["open", "review", "done", "fail"],
                description: "With alias, set an obligation's lifecycle status (open, review, done, or fail); without alias, filter listed items by status.",
            };
        }
        if (verbs.includes("discover") && isRecord(entry.inputSchemas.discover)) {
            const rawDiscoverProps: Record<string, JsonSchema> = {};
            FunctionalityManager.#collectSchemaProperties(entry.inputSchemas.discover, rawDiscoverProps, defs);
            const discoverProps: Record<string, JsonSchema> = {};
            for (const [key, prop] of Object.entries(rawDiscoverProps)) {
                if (key === "scope") continue;
                discoverProps[key] = prop;
            }
            const primaryInput = entry.discovery?.inputs[0] ?? "query";
            const allowsEmpty = entry.discovery?.emptyListsAll === true;
            properties.discover = {
                type: allowsEmpty ? ["string", "object", "boolean"] : ["string", "object"],
                description: allowsEmpty
                    ? `Search or list candidates without installing them. Pass a ${primaryInput} string, true / "" to list all, or an object.`
                    : `Search or inspect candidates without installing them. Pass a ${primaryInput} string or an object.`,
                ...(Object.keys(discoverProps).length === 0 ? {} : {
                    properties: discoverProps,
                    additionalProperties: false,
                }),
            };
        }
        if (verbs.includes("list")) {
            const listProperties: Record<string, JsonSchema> = {};
            FunctionalityManager.#collectSchemaProperties(entry.inputSchemas.list, listProperties, defs);
            for (const [key, prop] of Object.entries(listProperties)) {
                if (key === "scope") continue;
                FunctionalityManager.#mergeProperty(properties, key, prop);
            }
            if (isRecord(listProperties.scope)) {
                FunctionalityManager.#mergeProperty(properties, "scope", listProperties.scope);
            }
        }
        return {
            type: "object",
            additionalProperties: false,
            ...(Object.keys(patternProperties).length === 0 ? {} : { patternProperties }),
            properties,
            ...(Object.keys(defs).length === 0 ? {} : { $defs: defs }),
        };
    }

    static familyDetails(entry: FunctionalityFamilyEntry): string {
        const verbs = FunctionalityManager.#verbsFor(entry);
        const sections: string[] = [];
        const docBody = entry.documentBody === undefined ? "" : stripLeadingHeading(entry.documentBody);
        if (verbs.includes("discover") && entry.discovery?.details !== undefined && docBody.length === 0) {
            sections.push(entry.discovery.details);
        }
        if (verbs.includes("add") && entry.example !== undefined) {
            const exampleObj: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(entry.example)) {
                if (entry.family === "members" && (k === "files" || k === "file")) {
                    exampleObj.path = v;
                } else {
                    exampleObj[k] = v;
                }
            }
            sections.push(`Example arguments: \`${JSON.stringify(exampleObj)}\``);
        }
        if (docBody.length > 0) {
            sections.push(docBody);
        }
        return sections.join("\n\n");
    }

    static #familyTool(entry: FunctionalityFamilyEntry): RuntimeRegisteredTool {
        const verbs = FunctionalityManager.#verbsFor(entry);
        const summary = FunctionalityManager.familySummary(entry);
        const inputSchema = FunctionalityManager.#familyInputSchema(entry, verbs);
        const details = FunctionalityManager.familyDetails(entry);
        const description = [summary, details].filter((part) => part.length > 0).join("\n\n");
        return {
            target: entry.family,
            summary,
            ...(entry.traits === undefined ? {} : { traits: entry.traits }),
            invocation: {
                body: { role: "JSON arguments", required: false, mimetype: "application/json" },
                target: { role: "Plurnk tool", required: true, kind: "literal" },
                inputSchema,
            },
            ...(details.length === 0 ? {} : { details }),
            definition: {
                name: entry.family,
                description,
                inputSchema,
            },
        };
    }

    toolRegistry(workspaceId?: number): RuntimeToolRegistry {
        const familyTools = this.#entries(workspaceId)
            .filter((entry) => FunctionalityManager.#verbsFor(entry).length > 0)
            .map((entry) => FunctionalityManager.#familyTool(entry));
        const extras: RuntimeRegisteredTool[] = [];
        if (this.#includeQuestion(workspaceId)) extras.push(questionRegisteredTool);
        if (this.#storagePort !== undefined) extras.push(storageRegisteredTool);
        return { tools: extras.length === 0 ? familyTools : [...familyTools, ...extras] };
    }

    static #verbHasScope(entry: FunctionalityFamilyEntry, verb: FunctionalityVerb): boolean {
        const schema = entry.inputSchemas[verb];
        if (!isRecord(schema)) return false;
        if (isRecord(schema.properties) && Object.hasOwn(schema.properties, "scope")) return true;
        const branches = Array.isArray(schema.oneOf)
            ? schema.oneOf
            : Array.isArray(schema.anyOf)
              ? schema.anyOf
              : null;
        return branches !== null
            && branches.some((branch) => isRecord(branch) && isRecord(branch.properties) && Object.hasOwn(branch.properties, "scope"));
    }

    static #hasScope(entry: FunctionalityFamilyEntry): boolean {
        return FunctionalityManager.#verbHasScope(entry, "list");
    }

    static #writableScopes(entry: FunctionalityFamilyEntry, verb?: FunctionalityVerb): ReadonlySet<string> {
        const schema = verb !== undefined ? entry.inputSchemas[verb] : entry.inputSchemas.list;
        const extractScopeEnum = (candidate: unknown): string[] => {
            if (!isRecord(candidate)) return [];
            const out: string[] = [];
            if (isRecord(candidate.properties) && isRecord(candidate.properties.scope) && Array.isArray(candidate.properties.scope.enum)) {
                for (const item of candidate.properties.scope.enum) {
                    if (typeof item === "string") out.push(item);
                }
            }
            const branches = Array.isArray(candidate.oneOf)
                ? candidate.oneOf
                : Array.isArray(candidate.anyOf)
                  ? candidate.anyOf
                  : null;
            if (branches !== null) {
                for (const branch of branches) {
                    for (const item of extractScopeEnum(branch)) out.push(item);
                }
            }
            return out;
        };
        const found = extractScopeEnum(schema);
        if (found.length > 0) return new Set(found);
        return new Set(["workspace"]);
    }

    static #normalizeNonListScope(
        entry: FunctionalityFamilyEntry,
        normalized: Readonly<Record<string, unknown>>,
        verb?: FunctionalityVerb,
    ): Record<string, unknown> {
        const hasScope = verb !== undefined
            ? FunctionalityManager.#verbHasScope(entry, verb)
            : FunctionalityManager.#hasScope(entry);
        let out: Record<string, unknown> = !hasScope && normalized.scope === "workspace"
            ? (() => {
                const { scope: _scope, ...rest } = normalized;
                return rest;
            })()
            : { ...normalized };
        if (typeof out.origin === "string" && FunctionalityManager.#writableScopes(entry, verb).has(out.origin)) {
            const originScope = out.origin;
            if (!hasScope) {
                const { origin: _origin, ...rest } = out;
                out = rest;
            } else if (!Object.hasOwn(out, "scope")) {
                const { origin: _origin, ...rest } = out;
                out = { ...rest, scope: originScope };
            } else if (out.scope === originScope) {
                const { origin: _origin, ...rest } = out;
                out = rest;
            }
        }
        return out;
    }

    static #isSingleAliasInspect(
        entry: FunctionalityFamilyEntry,
        normalized: Readonly<Record<string, unknown>>,
    ): normalized is Readonly<Record<string, unknown>> & { readonly alias: string } {
        if (entry.family === "members" || typeof normalized.alias !== "string") return false;
        const nonScopeKeys = Object.keys(normalized).filter((key) => key !== "scope");
        return nonScopeKeys.includes("alias")
            && nonScopeKeys.every((key) => key === "alias" || LIST_FILTER_KEYS.has(key));
    }

    static #isScheduleTrigger(
        entry: FunctionalityFamilyEntry,
        normalized: Readonly<Record<string, unknown>>,
    ): boolean {
        if (entry.family !== "schedule" || normalized.trigger !== true) return false;
        const nonScopeKeys = Object.keys(normalized).filter((key) => key !== "scope");
        return nonScopeKeys.every((key) => key === "alias" || key === "trigger");
    }

    static #isScheduleStatus(
        entry: FunctionalityFamilyEntry,
        normalized: Readonly<Record<string, unknown>>,
    ): boolean {
        if (entry.family !== "schedule" || typeof normalized.alias !== "string" || typeof normalized.status !== "string") {
            return false;
        }
        const nonScopeKeys = Object.keys(normalized).filter((key) => key !== "scope");
        return nonScopeKeys.every((key) => key === "alias" || key === "status");
    }

    static #listFilterKeys(entry: FunctionalityFamilyEntry): ReadonlySet<string> {
        const props: Record<string, JsonSchema> = {};
        const defs: Record<string, JsonSchema> = {};
        FunctionalityManager.#collectSchemaProperties(entry.inputSchemas.list, props, defs);
        delete props.scope;
        return Object.keys(props).length > 0 ? new Set(Object.keys(props)) : LIST_FILTER_KEYS;
    }

    static #definitionKeys(entry: FunctionalityFamilyEntry): ReadonlySet<string> {
        const props: Record<string, JsonSchema> = {};
        const defs: Record<string, JsonSchema> = {};
        FunctionalityManager.#collectSchemaProperties(entry.inputSchemas.add, props, defs);
        FunctionalityManager.#collectSchemaProperties(entry.inputSchemas.replace, props, defs);
        delete props.alias;
        delete props.scope;
        delete props.file;
        delete props.files;
        return new Set(Object.keys(props));
    }

    // {§reno} {§functionality-model-projection}
    static #discoverAcceptsKey(entry: FunctionalityFamilyEntry, key: string): boolean {
        const props: Record<string, JsonSchema> = {};
        const defs: Record<string, JsonSchema> = {};
        FunctionalityManager.#collectSchemaProperties(entry.inputSchemas.discover, props, defs);
        return Object.hasOwn(props, key);
    }

    static #discoverTargetFromRest(
        entry: FunctionalityFamilyEntry,
        rest: Readonly<Record<string, unknown>>,
    ): { readonly primaryInput: string; readonly value: string; readonly consumedKey: string } | null {
        const primaryInput = entry.discovery?.inputs[0] ?? "query";
        const direct = rest[primaryInput];
        if (typeof direct === "string" && direct.trim().length > 0) {
            return { primaryInput, value: direct, consumedKey: primaryInput };
        }
        if (typeof rest.alias === "string" && rest.alias.trim().length > 0) {
            return { primaryInput, value: rest.alias, consumedKey: "alias" };
        }
        if (entry.family === "members") {
            if (typeof rest.file === "string" && rest.file.trim().length > 0) {
                return { primaryInput, value: rest.file, consumedKey: "file" };
            }
            if (Array.isArray(rest.files) && rest.files.length === 1 && typeof rest.files[0] === "string" && rest.files[0].trim().length > 0) {
                return { primaryInput, value: rest.files[0], consumedKey: "files" };
            }
        }
        return null;
    }

    static #knownParserFamilies: ReadonlySet<string> = new Set([
        "env", "mcp", "members", "personas", "schedule", "skills",
    ]);

    static #isSelfSessionAlias(raw: unknown, callingSessionName: string | null): boolean {
        if (typeof raw !== "string") return false;
        const trimmed = raw.trim();
        return trimmed === "self"
            || trimmed === "session://self"
            || (callingSessionName !== null && trimmed === callingSessionName);
    }

    static #needsScheduleSessionContext(normalized: Readonly<Record<string, unknown>>): boolean {
        const checkSelf = (v: unknown) =>
            typeof v === "string" && (v.trim() === "self" || v.trim() === "session://self" || !v.trim().includes("://"));
        if (checkSelf(normalized.target) || checkSelf(normalized.owner) || checkSelf(normalized.assignee)) return true;
        if (
            normalized.target === undefined
            && typeof normalized.prompt === "string"
            && normalized.prompt.trim().length > 0
            && normalized.discover === undefined
            && normalized.remove === undefined
            && normalized.enabled === undefined
            && normalized.trigger === undefined
            && normalized.status === undefined
        ) {
            return true;
        }
        if (isRecord(normalized.on)) {
            for (const hookKey of ["review", "done", "fail", "due"] as const) {
                const hook = normalized.on[hookKey];
                if (isRecord(hook) && checkSelf(hook.target)) return true;
            }
        }
        return false;
    }

    static #applyScheduleSessionContext(
        normalized: Record<string, unknown>,
        callingSessionName: string | null,
    ): Record<string, unknown> {
        if (callingSessionName === null || callingSessionName === "_plurnk") return normalized;
        const selfUri = `session://${callingSessionName}`;
        const out: Record<string, unknown> = { ...normalized };
        if (FunctionalityManager.#isSelfSessionAlias(out.target, callingSessionName)) {
            out.target = selfUri;
        } else if (
            out.target === undefined
            && typeof out.prompt === "string"
            && out.prompt.trim().length > 0
            && out.discover === undefined
            && out.remove === undefined
            && out.enabled === undefined
            && out.trigger === undefined
            && out.status === undefined
        ) {
            out.target = selfUri;
        }
        for (const pKey of ["owner", "assignee"] as const) {
            if (FunctionalityManager.#isSelfSessionAlias(out[pKey], callingSessionName)) {
                out[pKey] = selfUri;
            }
        }
        if (isRecord(out.on)) {
            const nextOn: Record<string, unknown> = { ...out.on };
            let changed = false;
            for (const hookKey of ["review", "done", "fail", "due"] as const) {
                const hook = nextOn[hookKey];
                if (isRecord(hook) && FunctionalityManager.#isSelfSessionAlias(hook.target, callingSessionName)) {
                    nextOn[hookKey] = { ...hook, target: selfUri };
                    changed = true;
                }
            }
            if (changed) out.on = nextOn;
        }
        return out;
    }

    static #normalizeFamilyInput(
        entry: FunctionalityFamilyEntry,
        rawParsed: Record<string, unknown>,
    ): Record<string, unknown> {
        const defKeys = FunctionalityManager.#definitionKeys(entry);
        const flattenedInput: Record<string, unknown> =
            entry.family !== "members"
            && isRecord(rawParsed.definition)
            && !defKeys.has("definition")
                ? (() => {
                    const { definition: nested, ...top } = rawParsed;
                    return { ...nested, ...top };
                })()
                : rawParsed;
        const lowered = FunctionalityManager.#knownParserFamilies.has(entry.family)
            ? PlurnkParser.lowerToolCall("plurnk", entry.family, flattenedInput, { tier: "model" })
            : null;
        const loweredStmt = lowered !== null && lowered.items.length === 1 && lowered.items[0]?.kind === "statement"
            ? lowered.items[0].statement
            : null;
        const baseInput: Record<string, unknown> =
            loweredStmt !== null
            && "runtime" in loweredStmt
            && loweredStmt.runtime === "plurnk"
            && loweredStmt.target?.raw === entry.family
                ? PlurnkParser.toMcpCall(loweredStmt).arguments
                : flattenedInput;
        if (entry.family === "members") {
            const isSingleTargetOp = Object.hasOwn(baseInput, "remove") || Object.hasOwn(baseInput, "enabled");
            const targetKey = isSingleTargetOp ? "file" : "files";
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(baseInput)) {
                if (v === undefined || (k === "discover" && v === false)) continue;
                const mapped = ["path", "paths", "files", "file", "glob", "name", "alias"].includes(k) ? targetKey : undefined;
                if (mapped !== undefined && !Object.hasOwn(baseInput, mapped) && !Object.hasOwn(out, mapped)) {
                    if (mapped === "files" && typeof v === "string") out.files = [v];
                    else if (mapped === "file" && Array.isArray(v) && v.length === 1 && typeof v[0] === "string") out.file = v[0];
                    else out[mapped] = v;
                } else if (k === "files" && typeof v === "string") {
                    out.files = [v];
                } else if (k === "file" && Array.isArray(v) && v.length === 1 && typeof v[0] === "string") {
                    out.file = v[0];
                } else {
                    out[k] = v;
                }
            }
            return out;
        }
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(baseInput)) {
            if (v === undefined || (k === "discover" && v === false)) continue;
            const mapped = ["name", "key", "server", "id"].includes(k) ? "alias" : undefined;
            if (mapped !== undefined && !Object.hasOwn(baseInput, mapped) && !Object.hasOwn(out, mapped)) {
                out[mapped] = v;
            } else {
                out[k] = v;
            }
        }
        return out;
    }

    static #validateControlFlags(
        entry: FunctionalityFamilyEntry,
        verbs: readonly FunctionalityVerb[],
        normalized: Readonly<Record<string, unknown>>,
    ): ExecResult | null {
        if (
            Object.hasOwn(normalized, "discover")
            && verbs.includes("discover")
            && entry.discovery?.emptyListsAll !== true
            && typeof normalized.discover === "boolean"
            && FunctionalityManager.#discoverTargetFromRest(entry, normalized) === null
        ) {
            const primaryInput = entry.discovery?.inputs[0] ?? "query";
            const sample = entry.family === "skills"
                ? "https://example.com/acme/skills.git"
                : entry.family === "members"
                    ? "docs/**"
                    : `<${primaryInput}>`;
            return Results.failure(
                "functionality",
                "arguments-invalid",
                400,
                `The ${entry.family} 'discover' field requires a ${primaryInput} string or object (received ${String(normalized.discover)}); pass {} to list configured ${entry.family}.`,
                {},
                {
                    family: entry.family,
                    field: "discover",
                    recovery: `mcp({ server: "plurnk", tool: ${JSON.stringify(entry.family)}, aside: "...", arguments: ${JSON.stringify({ discover: sample })} })`,
                    retryable: false,
                },
            );
        }
        if (Object.hasOwn(normalized, "remove") && verbs.includes("remove") && normalized.remove !== true) {
            const selector = entry.family === "members"
                ? { path: "<glob>", remove: true }
                : { alias: "<alias>", remove: true };
            return Results.failure(
                "functionality",
                "arguments-invalid",
                400,
                `The ${entry.family} 'remove' field must be boolean true (received ${describeValueKind(normalized.remove)}).`,
                {},
                {
                    family: entry.family,
                    field: "remove",
                    recovery: `mcp({ server: "plurnk", tool: ${JSON.stringify(entry.family)}, aside: "...", arguments: ${JSON.stringify(selector)} })`,
                    retryable: false,
                },
            );
        }
        if (
            Object.hasOwn(normalized, "enabled")
            && (verbs.includes("enable") || verbs.includes("disable"))
            && typeof normalized.enabled !== "boolean"
        ) {
            const selector = entry.family === "members"
                ? { path: "<glob>", enabled: true }
                : { alias: "<alias>", enabled: true };
            return Results.failure(
                "functionality",
                "arguments-invalid",
                400,
                `The ${entry.family} 'enabled' field must be a boolean (true or false; received ${describeValueKind(normalized.enabled)}).`,
                {},
                {
                    family: entry.family,
                    field: "enabled",
                    recovery: `mcp({ server: "plurnk", tool: ${JSON.stringify(entry.family)}, aside: "...", arguments: ${JSON.stringify(selector)} })`,
                    retryable: false,
                },
            );
        }
        return null;
    }

    static #resolveInvocation(
        entry: FunctionalityFamilyEntry,
        verbs: readonly FunctionalityVerb[],
        rawParsed: Record<string, unknown> | null,
    ): { verb: FunctionalityVerb; params: Record<string, unknown> } {
        if (rawParsed === null) {
            return { verb: "list", params: {} };
        }
        const normalized = FunctionalityManager.#normalizeFamilyInput(entry, rawParsed);
        const listParsed = !FunctionalityManager.#hasScope(entry) && normalized.scope === "workspace"
            ? (() => {
                const { scope: _scope, ...rest } = normalized;
                return rest;
            })()
            : normalized;
        const listFilterKeys = FunctionalityManager.#listFilterKeys(entry);
        if (Object.keys(listParsed).filter((key) => key !== "scope").every((key) => listFilterKeys.has(key))) {
            return { verb: "list", params: listParsed };
        }
        const rawNonScopeKeys = Object.keys(normalized).filter((key) => key !== "scope");
        let targetVerb: FunctionalityVerb = verbs.includes("add") ? "add" : (verbs.includes("replace") ? "replace" : "add");
        if (Object.hasOwn(normalized, "discover")) {
            targetVerb = "discover";
        } else if (Object.hasOwn(normalized, "remove")) {
            targetVerb = "remove";
        } else if (Object.hasOwn(normalized, "enabled") && (verbs.includes("enable") || verbs.includes("disable"))) {
            const defKeys = FunctionalityManager.#definitionKeys(entry);
            const hasDef = defKeys.size > 0
                ? rawNonScopeKeys.some((key) => defKeys.has(key))
                : rawNonScopeKeys.some((key) => key !== "enabled" && key !== "alias" && key !== "file" && key !== "files" && !LIST_FILTER_KEYS.has(key));
            if (!(normalized.enabled === true && hasDef)) {
                targetVerb = normalized.enabled === false ? "disable" : "enable";
            }
        }
        const parsed = FunctionalityManager.#normalizeNonListScope(entry, normalized, targetVerb);
        const nonScopeKeys = Object.keys(parsed).filter((key) => key !== "scope");
        if (Object.hasOwn(parsed, "discover")) {
            const { discover: rawDiscover, ...rawRest } = parsed;
            const stripUnacceptedAlias = (candidate: Record<string, unknown>): Record<string, unknown> => {
                if (!Object.hasOwn(candidate, "alias") || FunctionalityManager.#discoverAcceptsKey(entry, "alias")) {
                    return candidate;
                }
                const { alias: _alias, ...withoutAlias } = candidate;
                return withoutAlias;
            };
            if (typeof rawDiscover === "string") {
                const primaryInput = entry.discovery?.inputs[0] ?? "query";
                if (rawDiscover.trim().length === 0) {
                    const folded = FunctionalityManager.#discoverTargetFromRest(entry, rawRest);
                    if (folded !== null) {
                        const nextRest = { ...rawRest };
                        if (folded.consumedKey !== folded.primaryInput) delete nextRest[folded.consumedKey];
                        nextRest[folded.primaryInput] = folded.value;
                        return { verb: "discover", params: stripUnacceptedAlias(nextRest) };
                    }
                    if (entry.discovery?.emptyListsAll === true) {
                        return { verb: "discover", params: stripUnacceptedAlias(rawRest) };
                    }
                }
                return { verb: "discover", params: stripUnacceptedAlias({ ...rawRest, [primaryInput]: rawDiscover }) };
            }
            if (rawDiscover === true) {
                const folded = FunctionalityManager.#discoverTargetFromRest(entry, rawRest);
                if (folded !== null) {
                    const nextRest = { ...rawRest };
                    if (folded.consumedKey !== folded.primaryInput) delete nextRest[folded.consumedKey];
                    nextRest[folded.primaryInput] = folded.value;
                    return { verb: "discover", params: stripUnacceptedAlias(nextRest) };
                }
                return { verb: "discover", params: stripUnacceptedAlias(rawRest) };
            }
            if (isRecord(rawDiscover)) {
                return { verb: "discover", params: stripUnacceptedAlias({ ...rawRest, ...rawDiscover }) };
            }
            return { verb: "discover", params: parsed };
        }
        if (Object.hasOwn(parsed, "remove")) {
            if (parsed.remove === true) {
                const { remove: _remove, ...rest } = parsed;
                return { verb: "remove", params: rest };
            }
            return { verb: "remove", params: parsed };
        }
        if (Object.hasOwn(parsed, "enabled") && (verbs.includes("enable") || verbs.includes("disable"))) {
            const defKeys = FunctionalityManager.#definitionKeys(entry);
            const hasDefinitionPayload = defKeys.size > 0
                ? nonScopeKeys.some((key) => defKeys.has(key))
                : nonScopeKeys.some((key) => key !== "enabled" && key !== "alias" && key !== "file" && key !== "files" && !LIST_FILTER_KEYS.has(key));
            if (!(parsed.enabled === true && hasDefinitionPayload)) {
                if (typeof parsed.enabled === "boolean") {
                    const verb: FunctionalityVerb = parsed.enabled ? "enable" : "disable";
                    const { enabled: _enabled, ...rest } = parsed;
                    return { verb, params: rest };
                }
                return { verb: "enable", params: parsed };
            }
        }
        const upsertVerb: FunctionalityVerb = verbs.includes("add") ? "add" : (verbs.includes("replace") ? "replace" : "add");
        if (parsed.enabled === true) {
            const { enabled: _enabled, ...rest } = parsed;
            return { verb: upsertVerb, params: rest };
        }
        return { verb: upsertVerb, params: parsed };
    }

    override async run(args: ExecArgs): Promise<ExecResult> {
        const target = args.target;
        if (target === "question" && this.#includeQuestion(this.#workspaceId)) {
            return this.#question.run(args);
        }
        if (target === "storage" && this.#storagePort !== undefined) {
            return new StorageTool(this.#storagePort, {
                workspaceId: this.#workspaceId,
                ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
                ...(this.#writer === undefined ? {} : { writer: this.#writer }),
                metadata: { runtime: plurnkRuntimeDecl.name, glyph: plurnkRuntimeDecl.glyph },
            }).run(args);
        }
        const entry = this.#resolveEntry(target, this.#workspaceId);
        if (entry === undefined) {
            const available = this.toolRegistry(this.#workspaceId).tools.map((tool) => tool.target);
            return Results.failure("functionality", "verb-unknown", 400, `'${target ?? ""}' is not a plurnk tool.`, {}, {
                recovery: `Select one of ${available.join(", ")}.`,
                retryable: false,
            });
        }
        const verbs = FunctionalityManager.#verbsFor(entry);
        let parsedBody: Record<string, unknown> | null = null;
        if (args.body.trim().length > 0) {
            const objectRecovery = `mcp({ server: "plurnk", tool: ${JSON.stringify(entry.family)}, aside: "...", arguments: {} })`;
            let parsed: unknown;
            try {
                parsed = JSON.parse(args.body);
            } catch (cause) {
                return Results.failure("functionality", "arguments-not-json", 400, `The ${entry.family} arguments must be a JSON object.`, {}, {
                    recovery: objectRecovery,
                    retryable: false,
                    cause: ErrorDetail.preview(cause),
                });
            }
            if (!isRecord(parsed)) {
                return Results.failure("functionality", "arguments-invalid", 400, `The ${entry.family} arguments must be a JSON object.`, {}, {
                    recovery: objectRecovery,
                    retryable: false,
                });
            }
            parsedBody = parsed;
        }
        if (entry.family === "schedule" && parsedBody !== null) {
            let preNormalized = FunctionalityManager.#normalizeFamilyInput(entry, parsedBody);
            if (
                this.#sessionId !== undefined
                && this.#writer !== "client"
                && FunctionalityManager.#needsScheduleSessionContext(preNormalized)
            ) {
                const callingSessionName = await this.#coordinator.resolveCallingSessionName(
                    this.#workspaceId,
                    this.#sessionId,
                );
                preNormalized = FunctionalityManager.#applyScheduleSessionContext(preNormalized, callingSessionName);
                parsedBody = preNormalized;
            }
            const normalized = FunctionalityManager.#normalizeNonListScope(
                entry,
                preNormalized,
            );
            const isTrigger = FunctionalityManager.#isScheduleTrigger(entry, normalized);
            const isStatusUpdate = FunctionalityManager.#isScheduleStatus(entry, normalized);
            if (isTrigger || isStatusUpdate) {
                const actionName = isTrigger ? "workspace.schedule.run" : "workspace.schedule.status";
                const actionParams = isTrigger
                    ? { alias: normalized.alias }
                    : { alias: normalized.alias, status: normalized.status };
                let result: { status: number; body: unknown };
                let refusal: ExecResult | null = null;
                try {
                    result = await this.#coordinator.invokeAction(
                        actionName,
                        actionParams,
                        {
                            scope: "workspace",
                            workspaceId: this.#workspaceId,
                            ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
                        },
                    );
                } catch (cause) {
                    const problem = Problems.fromError(cause);
                    if (problem === null) throw cause;
                    refusal = cause instanceof OperationFailureError ? cause.result : { status: problem.status, problem };
                    result = { status: refusal.status, body: refusal };
                }
                args.setState(CHANNEL, "active");
                args.write(CHANNEL, JSON.stringify(result.body, null, 2), "application/json");
                args.setState(CHANNEL, result.status >= 400 ? "errored" : "closed");
                return refusal ?? { status: result.status };
            }
        }
        const normalizedRaw = parsedBody === null ? null : FunctionalityManager.#normalizeFamilyInput(entry, parsedBody);
        const normalizedInspect = normalizedRaw === null
            ? null
            : FunctionalityManager.#normalizeNonListScope(entry, normalizedRaw);
        if (
            normalizedInspect !== null
            && FunctionalityManager.#isSingleAliasInspect(entry, normalizedInspect)
            && verbs.includes("list")
        ) {
            const alias = normalizedInspect.alias.trim();
            const listRecovery = `mcp({ server: "plurnk", tool: ${JSON.stringify(entry.family)}, aside: "...", arguments: {} })`;
            if (alias.length === 0) {
                const invalid = Results.failure("functionality", "alias-required", 400, `${entry.family} alias must be a non-empty string.`, {}, {
                    family: entry.family,
                    recovery: listRecovery,
                    retryable: false,
                });
                args.setState(CHANNEL, "active");
                args.write(CHANNEL, JSON.stringify(invalid, null, 2), "application/json");
                args.setState(CHANNEL, "errored");
                return invalid;
            }
            const inspectParams: Record<string, unknown> = FunctionalityManager.#hasScope(entry) && normalizedInspect.scope !== undefined
                ? { scope: normalizedInspect.scope }
                : {};
            const identity = {
                workspaceId: this.#workspaceId,
                ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
                ...(this.#writer === undefined ? {} : { writer: this.#writer }),
            };
            let inspectBody: unknown;
            let inspectStatus = 200;
            let inspectRefusal: ExecResult | null = null;
            try {
                const listed = await this.#coordinator.invoke(
                    entry.family,
                    "list",
                    inspectParams,
                    identity,
                    "operation",
                    undefined,
                    args.signal,
                );
                const definitions = isRecord(listed.body) && Array.isArray(listed.body.definitions)
                    ? listed.body.definitions
                    : [];
                const found = definitions.find((item) => isRecord(item) && item.alias === alias);
                if (found === undefined) {
                    inspectRefusal = Results.failure("functionality", "alias-not-found", 404, `${entry.family} '${alias}' was not found.`, {}, {
                        family: entry.family,
                        alias,
                        retryable: false,
                    });
                    inspectStatus = 404;
                    inspectBody = inspectRefusal;
                } else if (entry.family === "schedule") {
                    inspectBody = {
                        family: "schedule",
                        alias,
                        executed: false,
                        definition: found,
                    };
                } else {
                    inspectBody = { family: entry.family, alias, definition: found };
                }
            } catch (cause) {
                const problem = Problems.fromError(cause);
                if (problem === null) throw cause;
                inspectRefusal = cause instanceof OperationFailureError ? cause.result : { status: problem.status, problem };
                inspectStatus = inspectRefusal.status;
                inspectBody = inspectRefusal;
            }
            args.setState(CHANNEL, "active");
            args.write(CHANNEL, JSON.stringify(inspectBody, null, 2), "application/json");
            args.setState(CHANNEL, inspectStatus >= 400 ? "errored" : "closed");
            return inspectRefusal ?? { status: inspectStatus };
        }
        if (normalizedInspect !== null) {
            const flagRefusal = FunctionalityManager.#validateControlFlags(entry, verbs, normalizedInspect);
            if (flagRefusal !== null) {
                args.setState(CHANNEL, "active");
                args.write(CHANNEL, JSON.stringify(flagRefusal, null, 2), "application/json");
                args.setState(CHANNEL, "errored");
                return flagRefusal;
            }
        }
        const resolved = FunctionalityManager.#resolveInvocation(entry, verbs, parsedBody);
        let verb = resolved.verb;
        const params = resolved.params;
        if (!verbs.includes(verb)) {
            return Results.failure("functionality", "verb-unknown", 400, `'${verb}' is not a ${entry.family} lifecycle verb.`, {}, {
                recovery: `Select one of ${verbs.join(", ")}.`,
                retryable: false,
            });
        }
        const identity = {
            workspaceId: this.#workspaceId,
            ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
            ...(this.#writer === undefined ? {} : { writer: this.#writer }),
        };
        const invokeVerb = async (candidateVerb: FunctionalityVerb, candidateParams: Record<string, unknown> = params) =>
            this.#coordinator.invoke(
                entry.family,
                candidateVerb,
                candidateParams,
                identity,
                "operation",
                {
                    onAuthorizationRequired: (aliases) => {
                        for (const alias of aliases) {
                            args.emit({
                                source: `functionality:${entry.family}`,
                                kind: "authorization_required",
                                level: "info",
                                message: entry.family === "mcp"
                                    ? `MCP server '${alias}' awaits sign-in (/mcp oauth ${alias}).`
                                    : `${entry.family} '${alias}' awaits authorization.`,
                            });
                        }
                    },
                },
                args.signal,
            );
        let result: { status: number; body: unknown };
        let refusal: ExecResult | null = null;
        try {
            if (
                entry.family === "members"
                && (verb === "remove" || verb === "enable" || verb === "disable")
                && Array.isArray(params.file)
                && params.file.length > 0
                && params.file.every((item): item is string => typeof item === "string" && item.trim().length > 0)
            ) {
                let latest: { status: number; body: unknown } | undefined;
                for (const file of params.file) {
                    latest = await invokeVerb(verb, { ...params, file });
                }
                result = latest!;
            } else {
                try {
                    result = await invokeVerb(verb);
                } catch (firstCause) {
                    const firstProblem = Problems.fromError(firstCause);
                    if (
                        verb === "add"
                        && verbs.includes("replace")
                        && firstProblem !== null
                        && firstProblem.type.endsWith("/alias-exists")
                    ) {
                        verb = "replace";
                        result = await invokeVerb("replace");
                    } else {
                        throw firstCause;
                    }
                }
            }
        } catch (cause) {
            // {§functionality-model-projection} — a coordinator refusal (alias taken, scope, admission) is the
            // verb's own outcome with its own status, never an executor fault: it streams as the result,
            // and the executor reports that same failure (status + Problem) as its operation result.
            const problem = Problems.fromError(cause);
            if (problem === null) throw cause;
            refusal = cause instanceof OperationFailureError ? cause.result : { status: problem.status, problem };
            result = { status: refusal.status, body: refusal };
        }
        args.setState(CHANNEL, "active");
        const formatted = verb === "list" && refusal === null
            ? FunctionalityManager.#formatListBody(result.body)
            : JSON.stringify(result.body, null, 2);
        args.write(CHANNEL, formatted, "application/json");
        // {§functionality-model-projection} Resource readiness (including 202 authorization-required) rides the JSON body;
        // the channel producer itself settles terminally (200 for 202 handoffs).
        args.setState(CHANNEL, result.status >= 400 ? "errored" : "closed");
        return refusal ?? { status: result.status === 202 ? 200 : result.status };
    }

    static #formatListBody(body: unknown): string {
        if (!isRecord(body) || !Array.isArray(body.definitions)) {
            return JSON.stringify(body, null, 2);
        }
        if (body.definitions.length === 0) {
            return JSON.stringify(body);
        }
        const lines = body.definitions.map((def) => `  ${JSON.stringify(def)}`);
        return `{\n  "family": ${JSON.stringify(body.family)},\n  "definitions": [\n${lines.join(",\n")}\n  ]\n}`;
    }
}
