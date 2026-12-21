// {§acp-actor-directory} {§message-source-scheme} Unified `acp://` scheme handler: pathless SCIM 2.0 User actor directory (`find`, `read`, proactive `send`) + `/sessions/...` retained message resources.

import {
    PathSyntax,
    extractExteriorActorId,
    isDefaultExteriorActor,
    isRecord,
    parseExteriorActor,
    renderJsonResult,
    scimUserToActorProfile,
    type ExteriorActorProfile,
    type FindStatement,
    type MatcherBody,
    type MessageResource,
    type MessageResourceReceipt,
    type ParsedPath,
    type ScimUser,
    type SendStatement,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import {
    Matcher,
    MessageAttachments,
    MessageScheme,
    Results,
    Slicer,
    type EntryAddress,
    type EntryCatalogItem,
    type EntryFindResult,
    type RepresentationPreparationRequest,
    type SchemeAddressCtx,
    type SchemeCtx,
    type SchemeHandler,
    type SchemeManifest,
    type SchemeResult,
} from "@plurnk/plurnk-schemes";
import type { ActorDirectory, ActorViewerContext } from "./actors.ts";

const emptyFindFields = (): Omit<EntryFindResult, "status"> => ({
    content: null,
    mimetype: null,
    results: [],
    itemsWeightTotal: 0,
    returnedItemsWeightTotal: 0,
    matchingPathCount: 0,
    matchLocationCount: 0,
});

const safeDecodeURIComponent = (raw: string): string => {
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
};

const isMessageResourcePath = (target: ParsedPath | null): boolean =>
    target?.kind === "url" && target.pathname !== "" && target.pathname !== "/";

const globToRegExp = (pattern: string): RegExp => {
    let source = "^";
    for (let i = 0; i < pattern.length; i += 1) {
        const ch = pattern.charAt(i);
        if (ch === "*") {
            source += ".*";
        } else if (ch === "?") {
            source += ".";
        } else if (ch === "\\" && i + 1 < pattern.length) {
            i += 1;
            source += pattern.charAt(i).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
        } else {
            source += ch.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
        }
    }
    source += "$";
    return new RegExp(source, "u");
};

const evaluateSimpleJsonPath = (root: unknown, expr: string): number => {
    const trimmed = expr.trim();
    if (!trimmed.startsWith("$")) return 0;
    const rest = trimmed.slice(1);
    if (rest.length === 0) return 1;

    const stepTokens: string[] = [];
    const tokenPattern = /\.\.([A-Za-z0-9_:-]+)|\.([A-Za-z0-9_:-]+|\*)|\[(?:'([^']+)'|"([^"]+)"|(\*|\d+))\]/gu;
    let cursor = 0;
    let recursiveKeys: Set<string> | null = null;
    for (const match of rest.matchAll(tokenPattern)) {
        if (match.index !== cursor) {
            return -1;
        }
        cursor = match.index + match[0].length;
        if (match[1] !== undefined) {
            recursiveKeys ??= new Set();
            recursiveKeys.add(`..${match[1]}`);
            stepTokens.push(`..${match[1]}`);
        } else {
            const key = match[2] ?? match[3] ?? match[4] ?? match[5] ?? "";
            stepTokens.push(key);
        }
    }
    if (cursor !== rest.length) return -1;

    let current: unknown[] = [root];
    for (const step of stepTokens) {
        const next: unknown[] = [];
        if (step.startsWith("..")) {
            const key = step.slice(2);
            const visit = (node: unknown): void => {
                if (Array.isArray(node)) {
                    for (const item of node) visit(item);
                } else if (isRecord(node)) {
                    if (Object.hasOwn(node, key) && node[key] !== undefined) {
                        next.push(node[key]);
                    }
                    for (const val of Object.values(node)) visit(val);
                }
            };
            for (const item of current) visit(item);
        } else if (step === "*") {
            for (const item of current) {
                if (Array.isArray(item)) next.push(...item);
                else if (isRecord(item)) next.push(...Object.values(item));
            }
        } else if (/^\d+$/u.test(step)) {
            const idx = Number(step);
            for (const item of current) {
                if (Array.isArray(item) && idx < item.length && item[idx] !== undefined) {
                    next.push(item[idx]);
                }
            }
        } else {
            for (const item of current) {
                if (isRecord(item) && Object.hasOwn(item, step) && item[step] !== undefined) {
                    next.push(item[step]);
                }
            }
        }
        current = next;
    }
    return current.length;
};

const matchActorDocument = (
    matcher: MatcherBody,
    actor: ScimUser,
    json: string,
): { readonly ok: true; readonly count: number } | { readonly ok: false; readonly failure: SchemeResult } => {
    switch (matcher.dialect) {
        case "unreadable":
            return {
                ok: false,
                failure: Results.failure(
                    "schemes:matcher",
                    "invalid-expression",
                    400,
                    matcher.message,
                    emptyFindFields(),
                    {
                        stage: "matcher",
                        recovery: matcher.recovery,
                        retryable: false,
                    },
                ),
            };
        case "xpath":
        case "graph": {
            const unsupported = Matcher.unsupported(matcher, "application/json");
            return {
                ok: false,
                failure: Results.assert({ ...emptyFindFields(), ...unsupported }),
            };
        }
        case "regex": {
            let re: RegExp;
            try {
                const flags = matcher.flags.includes("g") ? matcher.flags : `${matcher.flags}g`;
                re = new RegExp(matcher.pattern, flags);
            } catch {
                return {
                    ok: false,
                    failure: Results.failure(
                        "schemes:matcher",
                        "invalid-expression",
                        400,
                        "The regex matcher expression is invalid.",
                        emptyFindFields(),
                        { stage: "matcher", dialect: "regex", retryable: false },
                    ),
                };
            }
            let count = 0;
            for (const m of json.matchAll(re)) {
                count += 1;
                if (m[0].length === 0) re.lastIndex += 1;
            }
            return { ok: true, count };
        }
        case "jsonpath": {
            const evaluated = evaluateSimpleJsonPath(actor, matcher.raw);
            if (evaluated >= 0) {
                return { ok: true, count: evaluated };
            }
            return { ok: true, count: json.includes(matcher.raw) ? 1 : 0 };
        }
        case "glob":
        case "fts": {
            const needle = matcher.raw;
            if (needle.length === 0) return { ok: true, count: 1 };
            if (matcher.dialect === "glob" && PathSyntax.hasGlob(needle)) {
                const re = globToRegExp(needle);
                const matchedLines = json.split("\n").filter((line) => re.test(line)).length;
                return { ok: true, count: matchedLines > 0 ? matchedLines : re.test(json) ? 1 : 0 };
            }
            let count = 0;
            let pos = 0;
            while (pos <= json.length - needle.length) {
                const found = json.indexOf(needle, pos);
                if (found === -1) break;
                count += 1;
                pos = found + Math.max(1, needle.length);
            }
            return { ok: true, count };
        }
    }
};

const renderFindCatalog = (items: readonly EntryCatalogItem[]): string =>
    renderJsonResult(
        items.map((tuple) =>
            tuple.map((row) =>
                Object.fromEntries(
                    Object.entries(row)
                        .filter(([key, value]) => key !== "mimetype" && !(key === "weight" && value === undefined))
                        .map(([key, value]) => [key === "weight" ? "tokens" : key, value]),
                ),
            ),
        ),
    );

export default class AcpActorScheme implements SchemeHandler {
    readonly manifest: SchemeManifest;
    readonly #actors: ActorDirectory;
    readonly #messages: MessageScheme;
    #port: ApplicationPort | null = null;

    constructor(actors: ActorDirectory) {
        this.#actors = actors;
        this.#messages = new MessageScheme("acp");
        this.manifest = this.#messages.manifest;
    }

    bindApplicationPort(port: ApplicationPort): void {
        this.#port = port;
    }

    async #resolveViewer(ctx: SchemeCtx): Promise<ActorViewerContext> {
        const explicit = this.#actors.currentViewer();
        if (explicit !== undefined) {
            return explicit;
        }
        if (this.#port !== null) {
            const session = await this.#port
                .readSession({ workspaceId: ctx.workspaceId, identity: { id: ctx.sessionId } })
                .catch(() => null);
            if (session !== null) {
                if (
                    (session.capabilityScope === null || session.capabilityScope === undefined) &&
                    session.visibility !== "actor"
                ) {
                    return { isSteward: true };
                }
                const openMessages = await this.#port
                    .readOpenMessages({ workspaceId: ctx.workspaceId, sessionId: ctx.sessionId })
                    .catch(() => []);
                const distinctActors = new Set<string>();
                for (const msg of openMessages) {
                    if (msg.loopId !== ctx.loopId) continue;
                    const id = msg.actor?.id ?? extractExteriorActorId(msg.source ?? "");
                    if (id !== undefined) {
                        distinctActors.add(id);
                    }
                }
                const singleCallerId = distinctActors.size === 1 ? [...distinctActors][0] : undefined;
                return {
                    isSteward: false,
                    ...(singleCallerId !== undefined ? { callerActorId: singleCallerId } : {}),
                };
            }
        }
        return { isSteward: false };
    }

    async resolveEntryAddress(
        target: ParsedPath,
        ctx: SchemeAddressCtx,
        access: "read" | "write" = "read",
    ): Promise<EntryAddress | SchemeResult | null> {
        if (target.kind !== "url") return null;
        if (isMessageResourcePath(target)) {
            return this.#messages.resolveEntryAddress(target, ctx, access);
        }
        if (access === "write") {
            return Results.failure(
                "scheme:acp",
                "actor-immutable",
                405,
                `\`${target.raw}\` is a workspace actor profile; manage actors with workspace.actors.{set,remove}.`,
                {},
                { retryable: false },
            );
        }
        return {
            authority: safeDecodeURIComponent(target.hostname ?? ""),
            pathname: "",
        };
    }

    async prepareRepresentation(
        request: RepresentationPreparationRequest,
        ctx: SchemeCtx,
    ): Promise<SchemeResult> {
        if (request.pathname !== "" && request.pathname !== "/") {
            return this.#messages.prepareRepresentation(request, ctx);
        }
        const actorId = safeDecodeURIComponent(request.authority);
        const viewer = await this.#resolveViewer(ctx);
        const rawActor = isDefaultExteriorActor(actorId)
            ? undefined
            : (await this.#actors.inspectActor(ctx.workspaceId, actorId)).actor;
        const actor =
            rawActor !== undefined ? this.#actors.projectActorForViewer(rawActor, viewer) : undefined;
        if (actor === undefined) {
            await ctx.entries.delete("").catch(() => undefined);
            return Results.failure(
                "scheme:acp",
                "actor-not-found",
                404,
                `Actor 'acp://${actorId}' does not exist in this workspace.`,
                {},
                { retryable: false },
            );
        }
        const json = `${JSON.stringify(actor, null, 2)}\n`;
        const written = await ctx.entries.write("", {
            channels: {
                body: {
                    content: json,
                    mimetype: "application/json",
                },
            },
        });
        if (written.status >= 400) return written;
        return { status: 200 };
    }

    async find(statement: FindStatement, ctx: SchemeCtx): Promise<SchemeResult> {
        if (isMessageResourcePath(statement.target)) {
            const prepared = await this.#messages.prepareFind(statement, ctx);
            if (prepared.status >= 300) return prepared;
            return ctx.entries.operations.find(statement);
        }
        const rawHost = statement.target?.kind === "url" ? (statement.target.hostname ?? "") : "";
        const decodedHost = safeDecodeURIComponent(rawHost);
        const isBroad = rawHost.length === 0 || rawHost === "*" || PathSyntax.hasGlob(rawHost);
        const hostRegex =
            rawHost.length > 0 && rawHost !== "*" && PathSyntax.hasGlob(rawHost)
                ? globToRegExp(decodedHost)
                : null;

        const viewer = await this.#resolveViewer(ctx);
        const { actors: rawActors } = await this.#actors.listActors(ctx.workspaceId);
        const actors = rawActors
            .map((user) => this.#actors.projectActorForViewer(user, viewer))
            .filter((user): user is ScimUser => user !== undefined);
        const authorityMatched = actors.filter((actor) => {
            if (rawHost.length === 0 || rawHost === "*") return true;
            if (hostRegex !== null) {
                return hostRegex.test(actor.id) || hostRegex.test(encodeURIComponent(actor.id));
            }
            return actor.id === decodedHost;
        });

        if (!isBroad && authorityMatched.length === 0) {
            return Results.failure(
                "scheme:acp",
                "actor-not-found",
                404,
                `Actor 'acp://${decodedHost}' does not exist in this workspace.`,
                emptyFindFields(),
                { retryable: false },
            );
        }

        const catalogItems: EntryCatalogItem[] = [];
        let matchLocationCount = 0;
        for (const actor of authorityMatched) {
            const json = `${JSON.stringify(actor, null, 2)}\n`;
            let itemMatchCount: number | undefined;
            if (statement.matcher !== null) {
                const matched = matchActorDocument(statement.matcher, actor, json);
                if (!matched.ok) return matched.failure;
                if (matched.count === 0) continue;
                itemMatchCount = matched.count;
                matchLocationCount += matched.count;
            }
            const profile = scimUserToActorProfile(actor);
            const asideParts = [
                profile.handle,
                actor.displayName && actor.displayName !== profile.handle ? actor.displayName : undefined,
            ].filter((part): part is string => typeof part === "string" && part.length > 0);
            const weight = Math.max(1, Math.ceil(Buffer.byteLength(json, "utf8") / 4));
            const lines = json.split("\n").length - 1;
            catalogItems.push([
                {
                    path: `acp://${encodeURIComponent(actor.id)}`,
                    mimetype: "application/json",
                    weight,
                    lines,
                    ...(asideParts.length > 0 ? { aside: asideParts.join(" — ") } : {}),
                    ...(itemMatchCount !== undefined ? { matchLocationCount: itemMatchCount } : {}),
                },
            ]);
        }

        const matchingPathCount = catalogItems.length;
        const itemsWeightTotal = catalogItems.reduce((sum, item) => sum + item[0].weight, 0);
        const baseFields = {
            ...emptyFindFields(),
            itemsWeightTotal,
            matchingPathCount,
            matchLocationCount,
        };

        const marker = statement.lineMarker ?? { marks: [1, -1] };
        const page = Slicer.page(catalogItems, marker, { unit: "resource" });
        if (page.status !== 200) {
            if (page.problem === undefined) {
                throw new Error("AcpActorScheme.find pagination failed without Problem Details.");
            }
            return Results.assert({
                status: page.status,
                problem: page.problem,
                ...baseFields,
                ...(page.range !== undefined ? { range: page.range } : {}),
            });
        }

        if (statement.matcher !== null && matchingPathCount === 0) {
            return Results.assert({
                status: 204,
                ...baseFields,
                ...(page.range !== undefined ? { range: page.range } : {}),
            });
        }

        const results = page.items ?? [];
        const returnedItemsWeightTotal = results.reduce((sum, item) => sum + item[0].weight, 0);
        return Results.assert({
            status: 200,
            content: renderFindCatalog(results),
            mimetype: "application/json",
            results,
            itemsWeightTotal,
            returnedItemsWeightTotal,
            matchingPathCount,
            matchLocationCount,
            ...(page.range !== undefined ? { range: page.range } : {}),
        });
    }

    async send(statement: SendStatement, ctx: SchemeCtx): Promise<SchemeResult> {
        if (isMessageResourcePath(statement.target)) {
            return this.#messages.send(statement, ctx);
        }
        if (ctx.writer === "client") {
            return Results.failure(
                "scheme:acp",
                "send-forbidden",
                403,
                "Client principals cannot send outbound messages directly to 'acp://<id>'; use session/prompt.",
                {},
                { retryable: false },
            );
        }
        const rawHost = statement.target?.kind === "url" ? (statement.target.hostname ?? "") : "";
        const actorId = safeDecodeURIComponent(rawHost).trim();
        if (actorId.length === 0 || PathSyntax.hasGlob(rawHost)) {
            return Results.failure(
                "scheme:acp",
                "target-invalid",
                400,
                "Outbound send requires an exact 'acp://<id>' actor URI.",
                {},
                { retryable: false },
            );
        }
        const { policy, actor: existing } = await this.#actors.inspectActor(ctx.workspaceId, actorId);
        if (existing?.active === false) {
            return Results.failure(
                "scheme:acp",
                "actor-not-authorized",
                403,
                `Actor '${actorId}' is deactivated in this workspace.`,
                {},
                { retryable: false },
            );
        }
        if (!isDefaultExteriorActor(actorId) && policy === "closed" && existing === undefined) {
            return Results.failure(
                "scheme:acp",
                "actor-not-found",
                404,
                `Actor 'acp://${actorId}' is not a member of this workspace.`,
                {},
                { retryable: false },
            );
        }

        let profile: ExteriorActorProfile;
        if (existing !== undefined) {
            profile = scimUserToActorProfile(existing);
        } else if (isDefaultExteriorActor(actorId)) {
            profile = { id: "operator", handle: "operator" };
        } else {
            const parsed = parseExteriorActor(actorId, "acp");
            if (parsed === null) {
                return Results.failure(
                    "scheme:acp",
                    "actor-invalid",
                    400,
                    `Invalid exterior actor '${actorId}'.`,
                    {},
                    { retryable: false },
                );
            }
            profile = {
                id: parsed.id,
                handle: parsed.handle,
                ...(parsed.name !== undefined ? { name: parsed.name } : {}),
            };
        }

        const bodyText = statement.body?.raw ?? "";
        const attachmentTargets =
            Array.isArray(statement.attachments) && statement.attachments.length > 0
                ? statement.attachments
                : null;
        if (bodyText.trim().length === 0 && attachmentTargets === null) {
            return Results.failure(
                "scheme:acp",
                "body-required",
                400,
                "Outbound send to 'acp://<id>' requires non-empty text or attachments.",
                {},
                { retryable: false },
            );
        }

        let capturedAttachments: readonly (MessageResource & MessageResourceReceipt)[] | undefined;
        if (attachmentTargets !== null) {
            const captured = await ctx.resources.capture(attachmentTargets);
            if ("failure" in captured) return captured.failure;
            capturedAttachments = captured.attachments;
        }

        return Results.assert({
            status: 200,
            repliedTo: [`acp://${encodeURIComponent(profile.id)}`],
            repliedToActors: [profile],
            ...(capturedAttachments !== undefined
                ? { attachments: MessageAttachments.receipts(capturedAttachments) }
                : {}),
        });
    }
}
