import {
    BaseExecutor,
    ErrorDetail,
    Results,
    RuntimeInvocation,
    ToolInputSchema,
} from "@plurnk/plurnk-execs";
import { isRecord, formatJsonDocument } from "@plurnk/plurnk-contracts";
import type {
    ChannelDecl,
    Effect,
    ExecArgs,
    ExecResult,
    Executor,
    Notice,
    RuntimeAvailability,
    RuntimeDecl,
    RuntimeSummaryDecl,
    RuntimeToolRegistry,
} from "@plurnk/plurnk-execs";
import type ServerConnection from "./client.ts";
import { AuthorizationRequiredError, awaitsSignIn, type ServerCatalog } from "./client.ts";
import type { ContentBlock, Progress, Tool } from "@modelcontextprotocol/client";
import { buildMcpResourceUri } from "./resource-uri.ts";
import { HeaderDeclarationError } from "./protocolHeaders.ts";
import ContentProjection from "./ContentProjection.ts";
import type { ToolPolicy } from "./config.ts";
import type { McpCallerContext } from "./openWork.ts";
import { runWithMcpCaller } from "./wag.ts";
import { toolRegistry as presentTools } from "./ToolPresentation.ts";
import { instructionsLead, summaryLine } from "./Summary.ts";

const CHANNEL = "body";

// {§mcp-configuration}: the server's own purpose precedes a display label.
const authoredServerSummary = (catalog: ServerCatalog | undefined): string | undefined =>
    summaryLine(catalog?.server?.description)
        ?? instructionsLead(catalog?.instructions)
        ?? summaryLine(catalog?.server?.title);

export const serverSummary = (
    name: string,
    catalog: ServerCatalog | undefined,
): string => {
    const authored = authoredServerSummary(catalog);
    if (authored !== undefined) return authored;
    const tools = catalog?.tools.map((tool) => tool.name).join(", ");
    return tools === undefined || tools === ""
        ? `MCP server ${name}.`
        : `Tools: ${tools}.`;
};

// {§find}: purpose annotates the effective menu, never replaces it.
export const runtimeServerSummary = (
    name: string,
    catalog: ServerCatalog | undefined,
): RuntimeSummaryDecl => {
    const authored = authoredServerSummary(catalog);
    return (catalog?.tools.length ?? 0) === 0
        ? authored ?? `MCP server ${name}.`
        : { from: "tools", ...(authored === undefined ? {} : { description: authored }) };
};

// The channel carries the tool's RESULT, never the transport envelope: text parts as text with
// their own newlines (JSON when they parse as JSON), so a page rule and a scoped READ mean what
// they say and nothing reaches the model double-escaped. Non-text parts are ordinary resource
// links; the exact protocol result has its own non-published channel.
export type ToolResultShape = {
    readonly content?: readonly ContentBlock[];
    readonly structuredContent?: unknown;
    readonly isError?: boolean;
};

export const toolResultBody = async (result: ToolResultShape, runtime: string, entry?: ExecArgs["entry"]): Promise<{ content: string; mimetype: string }> => {
    const parts = result.content ?? [];
    if (parts.length === 0 && result.structuredContent !== undefined) {
        return { content: JSON.stringify(result.structuredContent, null, 2), mimetype: "application/json" };
    }
    const rendered: string[] = [];
    for (const part of parts) {
        const projected = await ContentProjection.project(part, {
            address: (uri) => buildMcpResourceUri(runtime, uri),
            ...(entry === undefined ? {} : {
                publish: (channel, name) => entry(null, channel.bytes ?? channel.content, {
                    mimetype: channel.mimetype, ...(name === undefined ? {} : { name }),
                }),
            }),
        });
        rendered.push(projected.type === "text" ? projected.text
            : `<${projected.uri}> — ${part.type === "resource_link" ? projected.name : projected.mimeType}`);
    }
    const text = rendered.join("\n");
    const formatted = formatJsonDocument(text);
    return { content: formatted ?? text, mimetype: formatted === undefined ? (parts.some((part) => part.type !== "text") ? "text/markdown" : "text/plain") : "application/json" };
};

// {§executor-results} — a bare JSON array or a JSON object with one top-level array property
// whose array length equals the requested or schema-default page size is a full page.
const PAGE_ARGUMENTS = Object.freeze([
    "per_page",
    "page_size",
    "pageSize",
    "page_limit",
    "pageLimit",
    "max_results",
    "maxResults",
    "limit",
]);

const pageArrayOf = (parsed: unknown): readonly unknown[] | null => {
    if (Array.isArray(parsed)) return parsed;
    if (!isRecord(parsed)) return null;
    const arrays = Object.values(parsed).filter(Array.isArray);
    return arrays.length === 1 ? (arrays[0] ?? null) : null;
};

const pageReceipt = (
    args: Readonly<Record<string, unknown>>,
    tool: Tool,
    body: { readonly content: string; readonly mimetype: string },
): { size: number; returned: number } | null => {
    if (body.mimetype !== "application/json") return null;
    const parsed: unknown = JSON.parse(body.content);
    const pageArray = pageArrayOf(parsed);
    if (pageArray === null) return null;
    const properties = isRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : {};
    for (const name of PAGE_ARGUMENTS) {
        const sent = args[name];
        const property = properties[name];
        const size = typeof sent === "number" ? sent : isRecord(property) ? property.default : undefined;
        if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) continue;
        return pageArray.length === size ? { size, returned: pageArray.length } : null;
    }
    return null;
};

// {§mcp-configuration} An enabled server that cannot run keeps its alias: core refuses a call to it with the
// reason its availability states, before anything runs ({§exec-target-routing}), so this executor never runs.
export class UnavailableServerExecutor extends BaseExecutor {
    readonly #availability: RuntimeAvailability;

    constructor(runtime: string, detail: string) {
        super({ runtime, glyph: "🔌" });
        this.#availability = { available: false, detail };
    }

    get channels(): Readonly<Record<string, ChannelDecl>> {
        return { [CHANNEL]: { mimetype: "application/json" }, json: { mimetype: "application/json" } };
    }

    override get publishedChannel(): string {
        return CHANNEL;
    }

    override async probe(): Promise<RuntimeAvailability> {
        return this.#availability;
    }

    async run(): Promise<ExecResult> {
        throw new Error(`MCP server '${this.runtime}' is unavailable and runs nothing: ${this.#availability.detail ?? ""}`);
    }
}

export const runtimeDetails = (name: string, catalog: ServerCatalog | undefined): string | undefined => {
    if (catalog === undefined) return undefined;
    const surfaces: string[] = [];
    if (catalog.resources.length > 0 || catalog.resourceTemplates.length > 0) {
        surfaces.push(`\`${name}:///resources\``);
    }
    if (catalog.prompts.length > 0) {
        surfaces.push(`\`${name}:///prompts\``);
    }
    if ((catalog.skills?.length ?? 0) > 0) {
        surfaces.push(`\`${name}:///skills\``);
    }
    const parts: string[] = [];
    if (surfaces.length > 0) {
        parts.push(`Server catalog (via \`plurnk\` \`read\`/\`find\`, including tool \`${name}:///resources/\` links): \`${name}:///\` (${surfaces.join(", ")}).`);
    }
    if (catalog.instructions !== undefined && catalog.instructions.trim() !== "") {
        parts.push(catalog.instructions.trim());
    }
    return parts.length === 0 ? undefined : parts.join("\n\n");
};

export const runtimeDecl = (name: string, summary: RuntimeSummaryDecl, instructions?: string): RuntimeDecl => ({
    name,
    glyph: "🔌",
    summary,
    ...(instructions === undefined || instructions.trim() === "" ? {} : { details: instructions }),
    resourcesPath: "/tools",
    invocation: {
        body: { role: "JSON arguments", required: false, mimetype: "application/json" },
        target: { role: "MCP tool", required: true, kind: "literal" },
        example: { target: "tool_name" },
    },
});

const message = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

const progressNotice = (
    runtime: string,
    tool: string,
    progress: Progress,
): Notice => ({
    source: `exec:${runtime}`,
    kind: "mcp_progress",
    level: "info",
    message: progress.message ?? (
        progress.total === undefined
            ? `MCP tool '${tool}' progressed to ${progress.progress}.`
            : `MCP tool '${tool}' progressed to ${progress.progress}/${progress.total}.`
    ),
    tool,
    progress: progress.progress,
    ...(progress.total === undefined ? {} : { total: progress.total }),
});

export default class McpExecutor extends BaseExecutor {
    // {§mcp-host-composition} — an HTML comment after the one JSON object is the writer's aside, not
    // arguments: read the object, never teach the tolerance (#758). Trailing fence lines after a
    // complete JSON object are stripped likewise (#1329).
    static #parseArguments(input: string): unknown {
        try { return JSON.parse(input); }
        catch (cause) {
            const stripped = input
                .replace(/(?:\r?\n {0,3}(?:`{3,}|~{3,})[^\r\n]*)+\s*$/u, "")
                .replace(/(?:\s*<!--[\s\S]*?-->)+\s*$/u, "");
            if (stripped === input) throw cause;
            return JSON.parse(stripped);
        }
    }

    readonly #connection: ServerConnection;
    readonly #tools: readonly string[] | null;
    // {§mcp-model-projection} — the enabled tools whose annotations.readOnlyHint is true.
    #read: ReadonlySet<string> = new Set();
    #registry: RuntimeToolRegistry | null = null;
    readonly #retainWorkspace: () => () => void;
    readonly #resolveCallerContext: ((workspaceId: number, sessionId: number) => Promise<McpCallerContext>) | undefined;
    #catalog: ServerCatalog | null = null;

    constructor(
        metadata: { runtime: string; glyph: string },
        connection: ServerConnection,
        retainWorkspace: () => () => void,
        policy: Partial<ToolPolicy> = {},
        resolveCallerContext?: (workspaceId: number, sessionId: number) => Promise<McpCallerContext>,
    ) {
        super(metadata);
        this.#connection = connection;
        this.#tools = policy.tools ?? null;
        this.#retainWorkspace = retainWorkspace;
        this.#resolveCallerContext = resolveCallerContext;
    }

    forContext(workspaceId: number, sessionId: number): Executor {
        return {
            runtime: this.runtime,
            glyph: this.glyph,
            channels: this.channels,
            defaultChannel: this.defaultChannel,
            publishedChannel: this.publishedChannel,
            manifest: this.manifest,
            probe: (signal) => this.probe(signal),
            effect: (target) => this.effect(target),
            prepare: (input) => this.prepare(input),
            toolRegistry: () => this.toolRegistry(),
            run: (args) => this.#run(args, { workspaceId, sessionId }),
        };
    }

    get channels(): Readonly<Record<string, ChannelDecl>> {
        return {
            [CHANNEL]: {
                mimetype: "application/json",
            },
            json: { mimetype: "application/json" },
        };
    }

    override effect(target: string | null): Effect {
        if (target === null || !this.#enabledTargets().has(target)) {
            throw new Error(`MCP effect classification received unregistered target '${target ?? ""}' on '${this.runtime}'.`);
        }
        return this.#read.has(target) ? "read" : "host";
    }

    override get publishedChannel(): string {
        return CHANNEL;
    }

    #selectTools(tools: readonly Tool[]): readonly Tool[] {
        const available = new Set(tools.map((tool) => tool.name));
        if (available.size !== tools.length) {
            throw new Error(`MCP server '${this.runtime}' returned duplicate tool names.`);
        }
        const configured = this.#tools ?? [];
        for (const name of configured) {
            if (!available.has(name)) {
                throw new Error(`Configured MCP tool '${name}' is absent from server '${this.runtime}'.`);
            }
        }
        return this.#tools === null
            ? tools
            : tools.filter((tool) => this.#tools?.includes(tool.name));
    }

    #enabledTargets(): ReadonlySet<string> {
        if (this.#registry === null) {
            throw new Error(`MCP tool registry for '${this.runtime}' was read before availability was established.`);
        }
        return new Set(this.#registry.tools.map((tool) => tool.target));
    }

    toolRegistry(): RuntimeToolRegistry {
        if (this.#registry === null) {
            throw new Error(`MCP tool registry for '${this.runtime}' was read before availability was established.`);
        }
        return this.#registry;
    }

    get catalog(): ServerCatalog {
        if (this.#catalog === null) {
            throw new Error(`MCP catalog for '${this.runtime}' was read before availability was established.`);
        }
        return this.#catalog;
    }

    override async probe(signal?: AbortSignal): Promise<RuntimeAvailability> {
        try {
            return await this.requireAvailable(signal);
        } catch (error) {
            return {
                available: false,
                detail: ErrorDetail.preview(message(error)),
            };
        }
    }

    async requireAvailable(signal?: AbortSignal): Promise<RuntimeAvailability> {
        const catalog = await this.#connection.catalog(signal);
        const selected = this.#selectTools(catalog.tools);
        this.#read = new Set(selected.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name));
        this.#registry = RuntimeInvocation.assertToolRegistry(
            presentTools(selected),
            "@plurnk/plurnk-mcp",
            this.runtime,
        );
        this.#catalog = catalog;
        return {
            available: true,
            detail: [
                `MCP ${catalog.protocolVersion}`,
                `${catalog.tools.length} tools`,
                `${catalog.resources.length} resources`,
                `${catalog.prompts.length} prompts`,
                ...(catalog.unsupportedLists.length === 0
                    ? []
                    : [`not implemented: ${catalog.unsupportedLists.join(", ")}`]),
            ].join("; "),
        };
    }

    async run(args: ExecArgs): Promise<ExecResult> {
        return this.#run(args);
    }

    async #run({
        runtime,
        body,
        target,
        signal,
        write,
        setState,
        emit,
        interact,
        entry,
    }: ExecArgs, caller?: { readonly workspaceId: number; readonly sessionId: number }): Promise<ExecResult> {
        const fail = (
            code: string,
            status: number,
            detail: string,
            extensions: Readonly<Record<string, unknown>>,
        ): ExecResult => {
            setState(CHANNEL, "errored");
            return Results.failure(
                "executor:mcp",
                code,
                status,
                detail,
                {},
                {
                    runtime,
                    stage: "mcp",
                    ...extensions,
                },
            );
        };
        const input = body.trim();
        if (target === null || target.length === 0) {
            return fail(
                "tool-required",
                400,
                "An MCP tool target is required.",
                {
                    recovery: `mcp({ server: ${JSON.stringify(runtime)}, tool: "<tool>", aside: "...", arguments: {} })`,
                    retryable: false,
                },
            );
        }
        if (!this.#enabledTargets().has(target)) {
            return fail(
                "tool-not-enabled",
                404,
                `MCP tool '${target}' is not enabled on '${runtime}'.`,
                {
                    tool: target,
                    retryable: false,
                },
            );
        }

        const registered = this.#registry?.tools.find((candidate) => candidate.target === target);
        const workingForm = (): string | null => registered === undefined
            ? null
            : ToolInputSchema.expression(runtime, registered.invocation, {
                exactTarget: target,
                schemaPath: `mcp:///${runtime}/${ToolInputSchema.targetSegment(target)}.json`,
            });

        let args: Record<string, unknown> = {};
        if (input.length > 0) {
            try {
                const parsed: unknown = McpExecutor.#parseArguments(input);
                if (!isRecord(parsed)) {
                    throw new TypeError("tool arguments must be an object");
                }
                args = parsed;
            } catch (cause) {
                // Name the form that works (https://repo.possumtech.com/plurnk/plurnk-bench/issues/6, #1228).
                const form = workingForm();
                return fail(
                    "invalid-tool-arguments",
                    400,
                    "MCP tool arguments must be one JSON object.",
                    {
                        tool: target,
                        retryable: false,
                        diagnostic: ErrorDetail.preview(message(cause)),
                        recovery: form ?? `mcp({ server: ${JSON.stringify(runtime)}, tool: ${JSON.stringify(target)}, aside: "...", arguments: {} })`,
                    },
                );
            }
        }

        const releaseWorkspace = this.#retainWorkspace();
        try {
            const tool = this.#catalog?.tools.find((candidate) => candidate.name === target);
            if (tool === undefined) {
                throw new Error(`MCP tool '${target}' is absent from the prepared catalog.`);
            }
            const callerContext = caller === undefined || this.#resolveCallerContext === undefined
                ? {}
                : await this.#resolveCallerContext(caller.workspaceId, caller.sessionId);
            const result = await runWithMcpCaller(callerContext, () =>
                this.#connection.callTool(
                    target,
                    args,
                    signal,
                    (progress) => emit(progressNotice(runtime, target, progress)),
                    interact,
                    tool,
                    callerContext.meta,
                ),
            );
            write("json", JSON.stringify(result, null, 2), "application/json");
            setState("json", "closed");
            const resultBody = await toolResultBody(result, runtime, entry);
            write(CHANNEL, resultBody.content, resultBody.mimetype);
            if (result.isError === true) {
                const diagnostic = (result.content ?? [])
                    .flatMap((part) => part.type === "text" && part.text.trim().length > 0 ? [part.text] : [])
                    .join("\n");
                return fail(
                    "tool-reported-error",
                    502,
                    "The MCP tool reported an error.",
                    {
                        tool: target,
                        retryable: false,
                        ...(diagnostic.length === 0 ? {} : { diagnostic: ErrorDetail.preview(diagnostic) }),
                    },
                );
            }
            setState(CHANNEL, "closed");
            const page = pageReceipt(args, tool, resultBody);
            return { status: 200, ...(page === null ? {} : { page }) };
        } catch (error) {
            if (error instanceof AuthorizationRequiredError) {
                // {§mcp-host-composition} — the alias now awaits a sign-in.
                return fail("authorization-required", 401, awaitsSignIn(runtime), { tool: target, retryable: false });
            }
            if (error instanceof HeaderDeclarationError) {
                // {§mcp-transports} — refused before any request leg; the declaration is a field.
                return fail(
                    "tool-header-invalid",
                    502,
                    `MCP tool '${target}' declares an invalid x-mcp-header; the tool was not called.`,
                    { tool: target, declaration: error.declaration, retryable: false },
                );
            }
            return fail(
                signal.aborted ? "cancelled" : "tool-call-failed",
                signal.aborted ? 499 : 502,
                signal.aborted
                    ? "The MCP tool call was cancelled."
                    : "The MCP tool call failed.",
                {
                    tool: target,
                    ...(signal.aborted ? {} : { diagnostic: ErrorDetail.preview(message(error)) }),
                    retryable: false,
                },
            );
        } finally {
            releaseWorkspace();
        }
    }
}
