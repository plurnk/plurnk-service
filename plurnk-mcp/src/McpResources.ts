import {
    Results,
    ResourceNames,
    type EntryCaps,
    type EntryData,
    type EntryFindResult,
    type EntryStorageReadResult,
    type EntryStorageWriteResult,
    type FindStatement,
    type RepresentationPreparationRequest,
    type RepresentationPreparationResult,
    type RuntimeSchemeFacet,
    type SchemeCtx,
    type SchemeResult,
    type SendStatement,
    type StreamSubscription,
} from "@plurnk/plurnk-schemes";
import { ResourceNotFoundError } from "@modelcontextprotocol/client";
import { SkillVerificationError } from "@modelcontextprotocol/client/ext/skills";
import { skillsCapabilityOf } from "@modelcontextprotocol/core/ext/skills";
import { PathSyntax, isRecord } from "@plurnk/plurnk-contracts";
import { ErrorDetail } from "@plurnk/plurnk-execs";
import type ServerConnection from "./client.ts";
import { AuthorizationRequiredError, awaitsSignIn, type ServerCatalog } from "./client.ts";
import { isDeterministicMcpFailure } from "./attachment.ts";
import type { McpCallerContext } from "./openWork.ts";
import { eventsCapabilityOf } from "./events.ts";
import ResourceContent from "./ResourceContent.ts";
import ContentProjection from "./ContentProjection.ts";
import { resourcePath } from "./resource-uri.ts";
import { runWithWagCaller } from "./wag.ts";

const ROOT = "/";
const RESOURCES = "/resources";
const RESOURCE_PREFIX = `${RESOURCES}/`;
const PROMPTS = "/prompts";
const PROMPT_PREFIX = `${PROMPTS}/`;
const SKILLS = "/skills";
const SKILL_PREFIX = `${SKILLS}/`;
const EVENTS = "/events";
const EVENT_PREFIX = `${EVENTS}/`;
const MESSAGES = "/messages";
const MESSAGE_PREFIX = `${MESSAGES}/`;
const RESOURCE_KIND = "mcp-resource";
const CATALOG_KIND = "mcp-resource-catalog";
const PROMPT_KIND = "mcp-prompt";
const SKILL_KIND = "mcp-skill";
const EVENT_KIND = "mcp-event-stream";

const diagnostic = (error: unknown): string => ErrorDetail.preview(error);

class ResourceAddressError extends Error {}

class EntryOperationFailure extends Error {
    readonly result: SchemeResult;

    constructor(result: SchemeResult) {
        super(result.problem?.detail ?? `Entry operation failed with status ${result.status}.`, {
            cause: result.problem,
        });
        this.result = result;
    }
}

const requireEntrySuccess = <T extends EntryStorageReadResult | EntryStorageWriteResult>(
    result: T,
): T => {
    const exact = Results.assert(result);
    if (Results.isErrorStatus(exact.status)) throw new EntryOperationFailure(exact);
    return exact;
};

const promptPath = (name: string): string =>
    `${PROMPT_PREFIX}${encodeURIComponent(name)}`;

const skillPath = (name: string): string =>
    `${SKILL_PREFIX}${encodeURIComponent(name)}`;

const eventPath = (name: string): string =>
    `${EVENT_PREFIX}${encodeURIComponent(name)}`;

// Project an MCP RFC 6570 URI template onto its single-segment `<server>:///resources/<encoded-uri>`
// address template, converting reserved `{+var}` expansions to percent-encoded `{var}` expansions.
const projectResourceTemplateAddress = (resourcesAddress: string, uriTemplate: string): string => {
    let projected = "";
    let cursor = 0;
    for (const match of uriTemplate.matchAll(/\{([^{}]+)\}/gu)) {
        const index = match.index ?? cursor;
        if (index > cursor) {
            projected += encodeURIComponent(uriTemplate.slice(cursor, index));
        }
        const expr = match[1];
        projected += expr.startsWith("+") ? `{${expr.slice(1)}}` : match[0];
        cursor = index + match[0].length;
    }
    if (cursor < uriTemplate.length) {
        projected += encodeURIComponent(uriTemplate.slice(cursor));
    }
    return `${resourcesAddress}/${projected}`;
};

const isMcpResourceNotFound = (cause: unknown): boolean => {
    const seen = new Set<unknown>();
    let cur: unknown = cause;
    while (typeof cur === "object" && cur !== null && !seen.has(cur)) {
        seen.add(cur);
        if (cur instanceof ResourceNotFoundError || cur.constructor?.name === "ResourceNotFoundError") {
            return true;
        }
        if (isRecord(cur)) {
            if (cur.code === -32002) return true;
            cur = cur.cause;
            continue;
        }
        break;
    }
    return false;
};

const preparationFailure = (
    server: string,
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>>,
): RepresentationPreparationResult => Results.failure(
    "scheme:mcp",
    code,
    status,
    detail,
    {},
    {
        server,
        stage: "mcp-resource",
        ...extensions,
    },
);

const findFailure = (
    server: string,
    code: string,
    status: number,
    detail: string,
    extensions: Readonly<Record<string, unknown>>,
): EntryFindResult => Results.failure(
    "scheme:mcp",
    code,
    status,
    detail,
    {
        content: null,
        mimetype: null,
        results: [],
        itemsWeightTotal: 0,
        returnedItemsWeightTotal: 0,
        matchingPathCount: 0,
        matchLocationCount: 0,
    },
    {
        server,
        stage: "mcp-resource",
        ...extensions,
    },
);

const preparationEntryFailure = (
    failure: EntryOperationFailure,
): RepresentationPreparationResult => Results.assertRepresentationPreparation({
    status: failure.result.status,
    problem: failure.result.problem,
});

const findEntryFailure = (
    failure: EntryOperationFailure,
): EntryFindResult => Results.assert({
    status: failure.result.status,
    problem: failure.result.problem,
    content: null,
    mimetype: null,
    results: [],
    itemsWeightTotal: 0,
    returnedItemsWeightTotal: 0,
    matchingPathCount: 0,
    matchLocationCount: 0,
});

const catalogEntry = (content: string, kind: string): EntryData => ({
    channels: {
        body: {
            content,
            mimetype: "application/json",
        },
    },
    attributes: { kind },
});

export interface PassiveStreamSink {
    readonly append: (args: {
        readonly workspaceId: number;
        readonly target: string;
        readonly content: string;
        readonly mimetype?: string;
        readonly mode?: "append" | "replace";
    }) => Promise<unknown>;
    readonly close: (args: {
        readonly workspaceId: number;
        readonly target: string;
    }) => Promise<unknown>;
}

interface ResourceStreamWatcher {
    readonly uri: string;
    readonly root: string;
    readonly entries: EntryCaps;
    readonly meta: Readonly<Record<string, unknown>> | undefined;
    readonly workloadSubject: string | undefined;
    readonly subscription: StreamSubscription;
}

interface PassiveResourceWatcher {
    readonly uri: string;
    readonly root: string;
    readonly workspaceId: number;
    readonly target: string;
    readonly entries: EntryCaps;
    readonly meta: Readonly<Record<string, unknown>> | undefined;
    readonly workloadSubject: string | undefined;
}

interface ActiveEventWatcher {
    readonly key: string;
    readonly abort: AbortController;
    readonly subscription?: StreamSubscription;
}

export default class McpResources {
    readonly #server: string;
    readonly #connection: ServerConnection;
    readonly #catalog: ServerCatalog;
    readonly #resolveCallerContext: ((workspaceId: number, sessionId: number) => Promise<McpCallerContext>) | undefined;
    readonly #openStreams: boolean;
    readonly #passiveStreams: PassiveStreamSink | undefined;
    readonly #resourceStreams = new Map<string, ResourceStreamWatcher>();
    readonly #passiveWatchers = new Map<string, PassiveResourceWatcher>();
    readonly #eventWatchers = new Map<string, ActiveEventWatcher>();

    constructor(
        server: string,
        connection: ServerConnection,
        catalog: ServerCatalog,
        resolveCallerContext?: (workspaceId: number, sessionId: number) => Promise<McpCallerContext>,
        openStreams = true,
        previous?: McpResources,
        passiveStreams?: PassiveStreamSink,
    ) {
        this.#server = server;
        this.#connection = connection;
        this.#catalog = catalog;
        this.#resolveCallerContext = resolveCallerContext;
        this.#openStreams = openStreams;
        this.#passiveStreams = passiveStreams;
        if (previous !== undefined) {
            for (const [uri, watcher] of previous.#resourceStreams) {
                if (!watcher.subscription.aborted) {
                    this.#resourceStreams.set(uri, watcher);
                }
            }
            for (const [uri, watcher] of previous.#passiveWatchers) {
                this.#passiveWatchers.set(uri, watcher);
            }
            for (const [key, watcher] of previous.#eventWatchers) {
                if (!watcher.abort.signal.aborted) {
                    this.#eventWatchers.set(key, watcher);
                }
            }
        }
    }

    get manifest(): RuntimeSchemeFacet["manifest"] {
        return {
            channels: { body: "text/markdown" },
            defaultChannel: "body",
            writableBy: ["model", "client", "_plurnk"],
        };
    }

    claims(pathname: string): boolean {
        return pathname === ROOT
            || pathname === RESOURCES
            || pathname.startsWith(RESOURCE_PREFIX)
            || pathname === PROMPTS
            || pathname.startsWith(PROMPT_PREFIX)
            || pathname === SKILLS
            || pathname.startsWith(SKILL_PREFIX)
            || pathname === EVENTS
            || pathname.startsWith(EVENT_PREFIX)
            || pathname === MESSAGES
            || pathname.startsWith(MESSAGE_PREFIX);
    }

    async notifyResourceUpdated(uri: string): Promise<void> {
        const watcher = this.#resourceStreams.get(uri);
        if (watcher !== undefined && !watcher.subscription.aborted) {
            this.#resourceStreams.delete(uri);
            try {
                const updated = await runWithWagCaller(watcher.workloadSubject, () =>
                    this.#connection.readResource(
                        uri,
                        watcher.subscription,
                        undefined,
                        watcher.meta,
                    ),
                );
                if (watcher.subscription.aborted) return;
                await this.#writeResourceResult(watcher.root, updated, watcher.entries);
                if (watcher.subscription.aborted) return;
                await watcher.subscription.close({ status: 200 }, "resource updated");
            } catch (error) {
                if (watcher.subscription.aborted) return;
                await watcher.subscription.close(
                    Results.failure(
                        "scheme:mcp",
                        "resource-update-failed",
                        502,
                        "MCP resource update read failed.",
                        {},
                        {
                            server: this.#server,
                            stage: "mcp-resource",
                            diagnostic: diagnostic(error),
                            retryable: true,
                        },
                    ),
                    "resource update failed",
                ).catch(() => undefined);
            }
            return;
        }

        const passive = this.#passiveWatchers.get(uri);
        if (passive === undefined) return;
        try {
            const updated = await runWithWagCaller(passive.workloadSubject, () =>
                this.#connection.readResource(
                    uri,
                    undefined,
                    undefined,
                    passive.meta,
                ),
            );
            const names = new ResourceNames();
            const paths: string[] = [];
            if (updated.contents.length !== 1) {
                for (const resource of updated.contents) {
                    const child = `${passive.root}/resources/${names.allocate(ResourceContent.name(resource), resource.uri)}`;
                    requireEntrySuccess(await passive.entries.write(child, {
                        channels: { body: ResourceContent.channel(resource) },
                        attributes: { kind: RESOURCE_KIND },
                    }));
                    paths.push(child);
                }
            }
            const body = updated.contents.length === 1
                ? ResourceContent.channel(updated.contents[0])
                : {
                    content: (await Promise.all(paths.map(async (path) => `<${await passive.entries.address(path)}>`))).join("\n"),
                    mimetype: "text/markdown",
                };
            const bodyContent = body.bytes !== undefined
                ? new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(body.bytes)
                : body.content;
            if (this.#passiveStreams !== undefined) {
                await this.#passiveStreams.append({
                    workspaceId: passive.workspaceId,
                    target: passive.target,
                    content: bodyContent,
                    mimetype: body.mimetype,
                    mode: "replace",
                });
            } else {
                requireEntrySuccess(await passive.entries.write(passive.root, {
                    channels: {
                        body: { ...body, state: "passive" },
                        json: { content: JSON.stringify(updated, null, 2), mimetype: "application/json" },
                    },
                    attributes: { kind: RESOURCE_KIND },
                }));
            }
        } catch {
            // Passive background updates do not fault the MCP connection on transient read errors.
        }
    }

    async closePassiveStreams(): Promise<void> {
        for (const watcher of [...this.#eventWatchers.values()]) {
            watcher.abort.abort(new Error("MCP connection closed."));
        }
        this.#eventWatchers.clear();
        const watchers = [...this.#passiveWatchers.values()];
        this.#passiveWatchers.clear();
        if (this.#passiveStreams === undefined || watchers.length === 0) return;
        await Promise.allSettled(
            watchers.map((watcher) =>
                this.#passiveStreams!.close({
                    workspaceId: watcher.workspaceId,
                    target: watcher.target,
                }),
            ),
        );
    }

    async #materializeCatalog(ctx: SchemeCtx): Promise<void> {
        const resourcesAddress = await ctx.entries.address(RESOURCES);
        const resources = await Promise.all(this.#catalog.resources.map(async (resource) => ({
            ...resource,
            address: await ctx.entries.address(resourcePath(resource.uri)),
        })));
        const resourceTemplates = this.#catalog.resourceTemplates.map((template) => ({
            ...template,
            addressTemplate: projectResourceTemplateAddress(resourcesAddress, template.uriTemplate),
        }));
        const prompts = await Promise.all(this.#catalog.prompts.map(async (prompt) => ({
            ...prompt,
            address: await ctx.entries.address(promptPath(prompt.name)),
        })));
        const catalogSkills = this.#catalog.skills ?? [];
        const skills = await Promise.all(catalogSkills.map(async (skill) => {
            const detailPath = skillPath(skill.frontmatter.name);
            return {
                uri: skill.uri,
                frontmatter: skill.frontmatter,
                ...(skill.resources === "dynamic"
                    ? { resources: "dynamic" as const }
                    : { resourceCount: skill.resources.length }),
                manifestAddress: await ctx.entries.address(detailPath),
                address: await ctx.entries.address(`${detailPath}/SKILL.md`),
            };
        }));
        const catalogEvents = this.#catalog.events ?? [];
        const events = await Promise.all(catalogEvents.map(async (ev) => ({
            ...ev,
            address: await ctx.entries.address(eventPath(ev.name)),
        })));
        const includeSkillsInRoot =
            skills.length > 0 || skillsCapabilityOf(this.#catalog.capabilities) !== undefined;
        const includeEventsInRoot =
            events.length > 0 || eventsCapabilityOf(this.#catalog.capabilities) !== undefined;
        requireEntrySuccess(await ctx.entries.write(
            ROOT,
            catalogEntry(JSON.stringify({
                resources,
                resourceTemplates,
                prompts,
                ...(includeSkillsInRoot ? { skills } : {}),
                ...(includeEventsInRoot ? { events } : {}),
            }, null, 2), "mcp-resource-index"),
        ));
        requireEntrySuccess(await ctx.entries.write(
            RESOURCES,
            catalogEntry(JSON.stringify({
                resources,
                resourceTemplates,
            }, null, 2), "mcp-resource-index"),
        ));
        requireEntrySuccess(await ctx.entries.write(
            PROMPTS,
            catalogEntry(JSON.stringify({ prompts }, null, 2), "mcp-prompt-index"),
        ));
        requireEntrySuccess(await ctx.entries.write(
            SKILLS,
            catalogEntry(JSON.stringify({ skills }, null, 2), "mcp-skill-index"),
        ));
        if (includeEventsInRoot) {
            requireEntrySuccess(await ctx.entries.write(
                EVENTS,
                catalogEntry(JSON.stringify({ events }, null, 2), "mcp-event-index"),
            ));
        }
        await Promise.all(this.#catalog.resources.map(async (resource) => {
            const pathname = resourcePath(resource.uri);
            const existing = await ctx.entries.read(pathname);
            if (existing.status !== 404) requireEntrySuccess(existing);
            if (existing.entry?.attributes?.kind === RESOURCE_KIND) return;
            requireEntrySuccess(await ctx.entries.write(
                pathname,
                catalogEntry(
                    JSON.stringify({
                        ...resource,
                        address: await ctx.entries.address(pathname),
                    }, null, 2),
                    CATALOG_KIND,
                ),
            ));
        }));
        await Promise.all(this.#catalog.prompts.map(async (prompt) => {
            const pathname = promptPath(prompt.name);
            const existing = await ctx.entries.read(pathname);
            if (existing.status !== 404) requireEntrySuccess(existing);
            if (existing.entry?.attributes?.kind === PROMPT_KIND) return;
            requireEntrySuccess(await ctx.entries.write(
                pathname,
                catalogEntry(
                    JSON.stringify({
                        ...prompt,
                        address: await ctx.entries.address(pathname),
                    }, null, 2),
                    "mcp-prompt-catalog",
                ),
            ));
        }));
        await Promise.all(catalogSkills.map(async (skill) => {
            const pathname = skillPath(skill.frontmatter.name);
            const existing = await ctx.entries.read(pathname);
            if (existing.status !== 404) requireEntrySuccess(existing);
            if (existing.entry?.attributes?.kind === SKILL_KIND) return;
            requireEntrySuccess(await ctx.entries.write(
                pathname,
                catalogEntry(
                    JSON.stringify({
                        ...skill,
                        address: await ctx.entries.address(`${pathname}/SKILL.md`),
                    }, null, 2),
                    "mcp-skill-catalog",
                ),
            ));
        }));
    }

    async #materializeSkill(pathname: string, ctx: SchemeCtx): Promise<void> {
        const rest = pathname.slice(SKILL_PREFIX.length);
        const slashIdx = rest.indexOf("/");
        if (slashIdx === -1) {
            if (rest.length === 0) {
                throw new ResourceAddressError(`Invalid MCP skill address '${pathname}'.`);
            }
            await this.#materializeCatalog(ctx);
            requireEntrySuccess(await ctx.entries.read(pathname));
            return;
        }
        const encodedName = rest.slice(0, slashIdx);
        const rawRel = rest.slice(slashIdx + 1);
        if (encodedName.length === 0 || rawRel.length === 0) {
            throw new ResourceAddressError(`Invalid MCP skill address '${pathname}'.`);
        }
        let skillName: string;
        let relPath: string;
        try {
            skillName = decodeURIComponent(encodedName);
            const segments = rawRel.split("/").map((seg) => decodeURIComponent(seg));
            if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
                throw new Error("Invalid relative path segment");
            }
            relPath = segments.join("/");
        } catch (cause) {
            throw new ResourceAddressError(`Invalid encoded MCP skill address '${pathname}'.`, { cause });
        }
        const callerContext = this.#resolveCallerContext === undefined
            ? {}
            : await this.#resolveCallerContext(ctx.workspaceId, ctx.sessionId);
        const catalogSkills = this.#catalog.skills ?? [];
        const skill =
            catalogSkills.find((s) => s.frontmatter.name === skillName)
            ?? (await runWithWagCaller(callerContext.workloadSubject, () => this.#connection.skills(ctx.signal)))
                .find((s) => s.frontmatter.name === skillName);
        if (skill === undefined) {
            throw new EntryOperationFailure(
                Results.failure(
                    "scheme:mcp",
                    "skill-not-found",
                    404,
                    `MCP server '${this.#server}' carries no skill named '${skillName}'.`,
                    {},
                    {
                        server: this.#server,
                        skill: skillName,
                        target: await ctx.entries.address(pathname),
                    },
                ),
            );
        }
        const file = await runWithWagCaller(callerContext.workloadSubject, () =>
            this.#connection.readSkill(
                skill,
                relPath === "SKILL.md" ? undefined : relPath,
                ctx.signal,
            ),
        );
        const bodyChannel =
            file.text !== undefined
                ? {
                      content: file.text,
                      mimetype: file.mimeType ?? (relPath.endsWith(".md") ? "text/markdown" : "text/plain"),
                  }
                : {
                      content: Buffer.from(file.bytes).toString("base64"),
                      mimetype: file.mimeType ?? "application/octet-stream",
                      encoding: "base64" as const,
                  };
        requireEntrySuccess(
            await ctx.entries.write(pathname, {
                channels: {
                    body: bodyChannel,
                    json: {
                        content: JSON.stringify(
                            {
                                uri: file.uri,
                                ...(file.mimeType !== undefined ? { mimeType: file.mimeType } : {}),
                                verified: file.verified,
                                size: file.bytes.byteLength,
                                ...(file.frontmatter !== undefined ? { frontmatter: file.frontmatter } : {}),
                            },
                            null,
                            2,
                        ),
                        mimetype: "application/json",
                    },
                },
                attributes: { kind: SKILL_KIND },
            }),
        );
    }

    async #materializePrompt(
        request: RepresentationPreparationRequest,
        ctx: SchemeCtx,
    ): Promise<void> {
        const [encoded, folder, leaf, ...tail] = request.pathname.slice(PROMPT_PREFIX.length).split("/");
        if (!encoded || (folder !== undefined && (folder !== "resources" || !leaf || tail.length !== 0))) {
            throw new ResourceAddressError(`Invalid MCP prompt address '${request.pathname}'.`);
        }
        if (folder !== undefined) {
            requireEntrySuccess(await ctx.entries.read(request.pathname));
            return;
        }
        let name: string;
        try {
            name = decodeURIComponent(encoded);
        } catch (cause) {
            throw new ResourceAddressError(`Invalid encoded MCP prompt address '${request.pathname}'.`, { cause });
        }
        const search = new URLSearchParams(
            request.target.kind === "url" ? request.target.query ?? "" : "",
        );
        const args: Record<string, string> = {};
        for (const [key, value] of search) {
            if (Object.hasOwn(args, key)) {
                throw new ResourceAddressError(`MCP prompt argument '${key}' occurs more than once.`);
            }
            args[key] = value;
        }
        const callerContext = this.#resolveCallerContext === undefined
            ? {}
            : await this.#resolveCallerContext(ctx.workspaceId, ctx.sessionId);
        const result = await runWithWagCaller(callerContext.workloadSubject, () =>
            this.#connection.getPrompt(
                name,
                Object.keys(args).length === 0 ? undefined : args,
                ctx.signal,
                (interaction, signal) => ctx.interactions.request(interaction, signal),
                callerContext.meta,
            ),
        );
        const names = new ResourceNames();
        const messages = [];
        for (const message of result.messages) {
            const content = await ContentProjection.project(message.content, {
                address: (uri) => ctx.entries.address(resourcePath(uri)),
                publish: async (channel, resourceName) => {
                    const child = `${request.pathname}/resources/${names.allocate(resourceName, JSON.stringify(message.content))}`;
                    requireEntrySuccess(await ctx.entries.write(child, {
                        channels: { body: channel },
                        attributes: { kind: RESOURCE_KIND },
                    }));
                    return ctx.entries.address(child);
                },
            });
            messages.push({ ...message, content });
        }
        requireEntrySuccess(await ctx.entries.write(request.pathname, {
            channels: {
                body: {
                    content: JSON.stringify({ ...result, messages }, null, 2),
                    mimetype: "application/json",
                },
                json: { content: JSON.stringify(result, null, 2), mimetype: "application/json" },
            },
            attributes: { kind: PROMPT_KIND },
        }));
    }

    async #writeResourceResult(
        root: string,
        result: Awaited<ReturnType<ServerConnection["readResource"]>>,
        entries: EntryCaps,
        passive = false,
    ): Promise<string[]> {
        const names = new ResourceNames();
        const paths: string[] = [];
        if (result.contents.length !== 1) {
            for (const resource of result.contents) {
                const child = `${root}/resources/${names.allocate(ResourceContent.name(resource), resource.uri)}`;
                requireEntrySuccess(await entries.write(child, {
                    channels: { body: ResourceContent.channel(resource) },
                    attributes: { kind: RESOURCE_KIND },
                }));
                paths.push(child);
            }
        }
        const rawBody = result.contents.length === 1 ? ResourceContent.channel(result.contents[0])
            : { content: (await Promise.all(paths.map(async (path) => `<${await entries.address(path)}>`))).join("\n"), mimetype: "text/markdown" };
        const body = passive ? { ...rawBody, state: "passive" as const } : rawBody;
        requireEntrySuccess(await entries.write(root, {
            channels: {
                body,
                json: { content: JSON.stringify(result, null, 2), mimetype: "application/json" },
            },
            attributes: { kind: RESOURCE_KIND },
        }));
        return paths;
    }

    async #materializeResource(pathname: string, ctx: SchemeCtx): Promise<void> {
        const [encoded, folder, leaf, ...tail] = pathname.slice(RESOURCE_PREFIX.length).split("/");
        if (!encoded || (folder !== undefined && (folder !== "resources" || !leaf || tail.length !== 0))) {
            throw new ResourceAddressError(`Invalid MCP resource address '${pathname}'.`);
        }
        let uri: string;
        try {
            uri = decodeURIComponent(encoded);
        } catch (cause) {
            throw new ResourceAddressError(`Invalid encoded MCP resource address '${pathname}'.`, { cause });
        }
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(uri)) {
            throw new ResourceAddressError(`MCP resource target '${uri}' is not a valid URI.`);
        }
        const callerContext = this.#resolveCallerContext === undefined
            ? {}
            : await this.#resolveCallerContext(ctx.workspaceId, ctx.sessionId);
        const meta = callerContext.meta;
        const workloadSubject = callerContext.workloadSubject;
        const result = await runWithWagCaller(workloadSubject, () =>
            this.#connection.readResource(
                uri,
                ctx.signal,
                (interaction, signal) => ctx.interactions.request(interaction, signal),
                meta,
            ),
        );
        const root = `${RESOURCE_PREFIX}${encoded}`;
        const subscribable = this.#catalog.capabilities.resources?.subscribe === true && pathname === root;
        const willOpenActiveStream =
            subscribable
            && this.#openStreams
            && ctx.loopId > 0
            && "subscriptions" in ctx
            && ctx.subscriptions !== undefined
            && !this.#resourceStreams.has(uri);
        const paths = await this.#writeResourceResult(
            root,
            result,
            ctx.entries,
            subscribable && this.#openStreams && !willOpenActiveStream && !this.#resourceStreams.has(uri),
        );
        if (pathname !== root && !paths.includes(pathname)) {
            throw new EntryOperationFailure(Results.failure("scheme:mcp", "resource-part-not-found", 404, "The resource response does not contain this part.", {}, { target: await ctx.entries.address(pathname) }));
        }
        if (subscribable && this.#openStreams) {
            const target = await ctx.entries.address(root);
            this.#passiveWatchers.set(uri, {
                uri,
                root,
                workspaceId: ctx.workspaceId,
                target,
                entries: ctx.entries,
                meta,
                workloadSubject,
            });
        }
        if (willOpenActiveStream && "subscriptions" in ctx && ctx.subscriptions !== undefined) {
            let closed = false;
            const subscription = await ctx.subscriptions.open(root, {
                cancel: async () => {
                    const active = this.#resourceStreams.get(uri)?.subscription;
                    this.#resourceStreams.delete(uri);
                    this.#passiveWatchers.delete(uri);
                    await this.#connection.deselectResource?.(uri);
                    if (closed || active === undefined) return;
                    closed = true;
                    await active.close(
                        Results.failure(
                            "lifecycle:cancel",
                            "stream-cancelled",
                            499,
                            "The MCP resource watch was cancelled.",
                            {},
                            { server: this.#server, stage: "mcp-resource", retryable: false },
                        ),
                        "resource watch cancelled",
                    );
                },
            });
            this.#resourceStreams.set(uri, {
                uri,
                root,
                entries: ctx.entries,
                meta,
                workloadSubject,
                subscription,
            });
        }
    }

    async #materializeEventStream(
        request: RepresentationPreparationRequest,
        ctx: SchemeCtx,
    ): Promise<void> {
        const encoded = request.pathname.slice(EVENT_PREFIX.length);
        if (encoded.length === 0 || encoded.includes("/")) {
            throw new ResourceAddressError(`Invalid MCP event address '${request.pathname}'.`);
        }
        let eventName: string;
        try {
            eventName = decodeURIComponent(encoded);
        } catch (cause) {
            throw new ResourceAddressError(`Invalid encoded MCP event address '${request.pathname}'.`, { cause });
        }
        const descriptor = (this.#catalog.events ?? []).find((ev) => ev.name === eventName);
        if (descriptor === undefined) {
            throw new EntryOperationFailure(
                Results.failure(
                    "scheme:mcp",
                    "event-not-found",
                    404,
                    `MCP server '${this.#server}' does not advertise event '${eventName}'.`,
                    {},
                    { server: this.#server, event: eventName, retryable: false },
                ),
            );
        }
        const eventArgs: Record<string, unknown> = {};
        const query = request.target.kind === "url" ? request.target.query : null;
        if (query !== null && query.length > 0) {
            const params = new URLSearchParams(query);
            for (const [k, v] of params.entries()) {
                eventArgs[k] = v;
            }
        }
        const root = request.pathname;
        const watcherKey = `${root}${query ? `?${query}` : ""}`;
        const existing = await ctx.entries.read(root);
        if (existing.status === 404) {
            requireEntrySuccess(await ctx.entries.write(root, {
                channels: {
                    body: {
                        content: "",
                        mimetype: "application/x-ndjson",
                        state: "passive",
                    },
                },
                attributes: { kind: EVENT_KIND, event: eventName },
            }));
        }
        if (!this.#openStreams || this.#eventWatchers.has(watcherKey)) {
            return;
        }
        const callerContext = this.#resolveCallerContext === undefined
            ? {}
            : await this.#resolveCallerContext(ctx.workspaceId, ctx.sessionId);
        const target = await ctx.entries.address(root);
        const abort = new AbortController();
        let subscription: StreamSubscription | undefined;
        let closed = false;
        if (ctx.loopId > 0 && "subscriptions" in ctx && ctx.subscriptions !== undefined) {
            subscription = await ctx.subscriptions.open(root, {
                cancel: async () => {
                    this.#eventWatchers.delete(watcherKey);
                    abort.abort(new Error("MCP event stream cancelled."));
                    if (closed || subscription === undefined) return;
                    closed = true;
                    await subscription.close(
                        Results.failure(
                            "lifecycle:cancel",
                            "stream-cancelled",
                            499,
                            "The MCP event subscription was cancelled.",
                            {},
                            { server: this.#server, stage: "mcp-event", retryable: false },
                        ),
                        "event subscription cancelled",
                    );
                },
            });
        }
        this.#eventWatchers.set(watcherKey, { key: watcherKey, abort, subscription });
        void runWithWagCaller(callerContext.workloadSubject, () =>
            this.#connection.driveEvent({
                descriptor,
                ...(Object.keys(eventArgs).length > 0 ? { arguments: eventArgs } : {}),
                signal: abort.signal,
                onEvent: async (occurrence) => {
                    const line = `${JSON.stringify(occurrence)}\n`;
                    if (this.#passiveStreams !== undefined) {
                        await this.#passiveStreams.append({
                            workspaceId: ctx.workspaceId,
                            target,
                            content: line,
                            mimetype: "application/x-ndjson",
                            mode: "append",
                        });
                    } else {
                        const prev = await ctx.entries.read(root);
                        const prevContent = prev.status === 200 ? (prev.entry?.channels.body?.content ?? "") : "";
                        await ctx.entries.write(root, {
                            channels: {
                                body: {
                                    content: `${prevContent}${line}`,
                                    mimetype: "application/x-ndjson",
                                    state: "passive",
                                },
                            },
                            attributes: { kind: EVENT_KIND, event: eventName },
                        });
                    }
                    if (!closed && subscription !== undefined && !subscription.aborted) {
                        closed = true;
                        await subscription.close({ status: 200 }, "event received");
                    }
                },
                onTerminated: () => {
                    this.#eventWatchers.delete(watcherKey);
                    if (this.#passiveStreams !== undefined) {
                        void this.#passiveStreams.close({ workspaceId: ctx.workspaceId, target }).catch(() => undefined);
                    }
                },
            }),
        ).catch(() => {
            this.#eventWatchers.delete(watcherKey);
        });
    }

    async prepareRepresentation(
        request: RepresentationPreparationRequest,
        ctx: SchemeCtx,
    ): Promise<RepresentationPreparationResult> {
        const pathname = request.pathname;
        try {
            if (pathname === MESSAGES || pathname.startsWith(MESSAGE_PREFIX)) {
                return await ctx.messages.prepare(request.target.raw);
            }
            const exactResource = pathname.startsWith(RESOURCE_PREFIX)
                && !/[*?[\]{}]/.test(pathname);
            if (exactResource) {
                await this.#materializeResource(pathname, ctx);
            } else if (pathname.startsWith(PROMPT_PREFIX) && !/[*?[\]{}]/.test(pathname)) {
                await this.#materializePrompt(request, ctx);
            } else if (pathname.startsWith(SKILL_PREFIX) && !/[*?[\]{}]/.test(pathname)) {
                await this.#materializeSkill(pathname, ctx);
            } else if (pathname.startsWith(EVENT_PREFIX) && !/[*?[\]{}]/.test(pathname)) {
                await this.#materializeEventStream(request, ctx);
            } else {
                await this.#materializeCatalog(ctx);
            }
            return { status: 200 };
        } catch (error) {
            if (error instanceof EntryOperationFailure) {
                return preparationEntryFailure(error);
            }
            if (error instanceof AuthorizationRequiredError) {
                // {§mcp-host-composition} — the alias now awaits a sign-in.
                return preparationFailure(this.#server, "authorization-required", 401, awaitsSignIn(this.#server), { retryable: false });
            }
            if (error instanceof SkillVerificationError) {
                return preparationFailure(
                    this.#server,
                    "skill-verification-failed",
                    502,
                    error.message,
                    {
                        reason: error.reason,
                        uri: error.uri,
                        ...(error.differences.length > 0 ? { differences: error.differences } : {}),
                        retryable: false,
                    },
                );
            }
            if (isMcpResourceNotFound(error)) {
                return preparationFailure(
                    this.#server,
                    "resource-not-found",
                    404,
                    "The MCP resource was not found.",
                    {
                        diagnostic: diagnostic(error),
                        retryable: false,
                    },
                );
            }
            const invalidAddress = error instanceof ResourceAddressError;
            return preparationFailure(
                this.#server,
                invalidAddress ? "resource-address-invalid" : "resource-read-failed",
                invalidAddress ? 400 : 502,
                invalidAddress
                    ? "The MCP resource address is invalid."
                    : "MCP resource preparation failed.",
                {
                    diagnostic: diagnostic(error),
                    retryable: !invalidAddress && !isDeterministicMcpFailure(error),
                },
            );
        }
    }

    async find(statement: FindStatement, ctx: SchemeCtx): Promise<EntryFindResult> {
        try {
            if (statement.target !== null && statement.target.kind === "url") {
                const pathname = PathSyntax.decodeParens(statement.target.pathname);
                if (pathname === MESSAGES || pathname.startsWith(MESSAGE_PREFIX)) {
                    const prepared = await ctx.messages.prepare();
                    if (Results.isErrorStatus(prepared.status)) {
                        return findEntryFailure(new EntryOperationFailure(prepared));
                    }
                    return await ctx.entries.operations.find(statement);
                }
            }
            await this.#materializeCatalog(ctx);
            return await ctx.entries.operations.find(statement);
        } catch (error) {
            if (error instanceof EntryOperationFailure) return findEntryFailure(error);
            return findFailure(
                this.#server,
                "resource-find-failed",
                502,
                "MCP resource listing failed.",
                {
                    diagnostic: diagnostic(error),
                    retryable: !isDeterministicMcpFailure(error),
                },
            );
        }
    }

    async send(statement: SendStatement, ctx: SchemeCtx): Promise<SchemeResult> {
        return ctx.messages.reply(statement);
    }
}
